import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { mergeSummaryWithFacets } from "../../src/core/session-activity";
import { taskMainSessionHandoverRequestSchema } from "../../src/core/task-main-session-handover-contract";
import { renderTaskMainSessionHandoverReportPrompt } from "../../src/server/task-main-session-handover-coordinator";
import { captureTaskMainSessionHandoverReportNativeIdentity } from "../../src/state/capture-task-main-session-handover-report-native-identity";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../../src/state/complete-task-main-session-handover-after-user-message";
import { confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks } from "../../src/state/confirm-task-main-session-handover-input-after-correlated-processing-hooks";
import { loadWorkspaceState, mutateWorkspaceState } from "../../src/state/workspace-state";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	findFixtureTaskCard,
	fixture,
	maintainedHandoverAgentIds,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

describe.sequential("主会话交接的持久控制与会话身份", () => {
	it.each(
		maintainedHandoverAgentIds.flatMap((sourceAgentId) =>
			maintainedHandoverAgentIds.map((targetAgentId) => [sourceAgentId, targetAgentId] as const),
		),
	)("材料交接 %s → %s 复用同一流程并保留原主", async (sourceAgentId, targetAgentId) =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId: sourceAgentId,
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId,
				},
			};
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: f.live,
				value: null,
			}));
			const coordinator = f.create();
			const prepared = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(prepared.material.sourceAgentId).toBe(sourceAgentId);
			expect(prepared.material.userIntentContext).toMatchObject({
				providerAvailability: "unavailable",
				workUnitReference: { taskId: "task-1", workspaceId: f.scope.workspaceId },
			});
			await coordinator.request(
				f.scope,
				taskMainSessionHandoverRequestSchema.parse({
					...request,
					destination: { kind: "new_agent_session", agentId: targetAgentId },
				}),
			);
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const record = findFixtureTaskCard(state.board).taskMainSessionHandover;
			assert(record);
			expect(record?.status).toBe("awaiting_user_message");
			expect(state.sessions[record.targetTaskConversationSessionId]?.agentId).toBe(targetAgentId);
			expect(state.sessions["task-1"]?.agentId).toBe(sourceAgentId);
			expect(state.sessions["task-1"]?.taskConversationSessionMetadata?.taskConversationSessionRole).toBe(
				"task_collaborator",
			);
			const report = f.sendTaskChatMessage.mock.calls[0]?.[1].text ?? "";
			expect(report.startsWith("/plan ")).toBe(targetAgentId === "codex");
			expect(f.startTaskSession.mock.calls[0]?.[1].agentId).toBe(targetAgentId);
			expect(f.prepareNativeFork).not.toHaveBeenCalled();
		}),
	);

	it("跨 harness 的完整复刻在创建任何目标前拒绝，不降级成材料交接", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			await expect(
				coordinator.request(
					f.scope,
					taskMainSessionHandoverRequestSchema.parse({
						...request,
						destination: {
							kind: "new_agent_session",
							agentId: "omp",
							contextInheritanceMode: "fork_complete_native_conversation",
						},
					}),
				),
			).rejects.toThrow("同一 Agent");
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(
				findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board).mainTaskConversationSessionId,
			).toBeUndefined();
		}));

	it.each(["claude", "omp", "codex"] as const)("%s 缺少转录路径时预览与请求门禁一致", async (agentId) =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId,
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId: agentId,
					transcriptPath: null,
				},
			};
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			const availability = preview.targetAgentCapabilities?.find(
				(entry) => entry.agentId === agentId,
			)?.completeNativeConversationForkAvailability;
			const forkRequest = taskMainSessionHandoverRequestSchema.parse({
				...request,
				destination: {
					kind: "new_agent_session",
					agentId,
					contextInheritanceMode: "fork_complete_native_conversation",
				},
			});
			if (agentId === "codex") {
				expect(availability).toEqual({ available: true, unavailableReason: null });
				await coordinator.request(f.scope, forkRequest);
				await coordinator.sweep();
				expect(f.prepareNativeFork).toHaveBeenCalledOnce();
			} else {
				expect(availability?.available).toBe(false);
				expect(availability?.unavailableReason).toContain("原生转录路径");
				await expect(coordinator.request(f.scope, forkRequest)).rejects.toMatchObject({ code: "BAD_REQUEST" });
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record).toBeNull();
				expect(f.startTaskSession).not.toHaveBeenCalled();
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				expect(f.prepareNativeFork).not.toHaveBeenCalled();
			}
			expect(f.startTaskSession).toHaveBeenCalledOnce();
			expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
		}),
	);

	it.each([
		{ agentId: "claude", transport: "pty_terminal" },
		{ agentId: "omp", transport: "pty_terminal" },
		{ agentId: "omp", transport: "acp_stdio_subprocess" },
	] as const)("$agentId/$transport 原生 fork 接任按独立子身份启动，保留来源通道", async ({ agentId, transport }) =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId,
				sessionTransport: transport,
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId: agentId,
				},
			};
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: f.live,
				value: null,
			}));
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(
				preview.targetAgentCapabilities?.find((entry) => entry.agentId === agentId)
					?.completeNativeConversationForkAvailability,
			).toEqual({ available: true, unavailableReason: null });
			await coordinator.request(
				f.scope,
				taskMainSessionHandoverRequestSchema.parse({
					...request,
					destination: {
						kind: "new_agent_session",
						agentId,
						contextInheritanceMode: "fork_complete_native_conversation",
					},
				}),
			);
			await coordinator.sweep();
			await coordinator.sweep();
			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(record?.status).toBe("awaiting_user_message");
			assert(record);
			expect(f.prepareTranscriptNativeFork).toHaveBeenCalledTimes(1);
			expect(f.prepareNativeFork).not.toHaveBeenCalled();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(
				state.sessions[record.targetTaskConversationSessionId]?.agentNativeConversationSessionIdentity,
			).toMatchObject({ sourceAgentId: agentId, nativeSessionId: "88888888-8888-4888-8888-888888888888" });
			expect(f.startTaskSession.mock.calls[0]?.[1]).toMatchObject({
				priorAgentConversationResumption: {
					resumptionCause: "main_session_handover_existing_target_resume" as const,
				},
				requestedAgentSessionTransport: transport,
				startInPlanMode: true,
			});
		}),
	);

	it("非 Codex 失败交接按原目标和原材料恢复，旧 Codex 入口不能改变它", async () =>
		fixture(async (f) => {
			f.sendTaskChatMessage.mockRejectedValueOnce(new Error("发送回执未知"));
			const coordinator = f.create();
			await coordinator.request(
				f.scope,
				taskMainSessionHandoverRequestSchema.parse({
					...request,
					destination: { kind: "new_agent_session", agentId: "kimi" },
				}),
			);
			await coordinator.sweep();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			expect(failed.status).toBe("failed");
			const recovery = {
				taskId: "task-1",
				expectedHandoverId: failed.handoverId,
				expectedReportDeliveryAttempt: failed.reportDeliveryAttempt,
				requestId: "77777777-7777-4777-8777-777777777777",
				acknowledgePossibleDuplicateReport: true as const,
			};
			await expect(coordinator.recoverWithNewCodexSession(f.scope, recovery)).rejects.toThrow("旧 Codex");
			await coordinator.recoverWithNewAgentSession(f.scope, recovery);
			await coordinator.sweep();
			await coordinator.sweep();
			const restored = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(restored);
			expect(restored.status).toBe("awaiting_user_message");
			expect(restored?.materialDirectoryPath).toBe(failed.materialDirectoryPath);
			expect(restored?.targetTaskConversationSessionId).not.toBe(failed.targetTaskConversationSessionId);
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(state.sessions[restored.targetTaskConversationSessionId]?.agentId).toBe("kimi");
			expect(state.sessions[failed.targetTaskConversationSessionId]?.agentId).toBe("kimi");
		}));

	it.each(["droid", "kiro"] as const)(
		"%s 缺原生身份时，输入前置 hook 不算接受，关联处理证据跨状态持久生效",
		async (agentId) =>
			fixture(async (f) => {
				const originalStart = f.startTaskSession.getMockImplementation();
				assert(originalStart);
				f.startTaskSession.mockImplementationOnce(async (...args) => {
					const result = await originalStart(...args);
					assert(result.summary);
					const summary = {
						...result.summary,
						agentNativeConversationSessionIdentity: undefined,
						runtimeSessionIncarnationId: "66666666-6666-4666-8666-666666666666",
					};
					f.live[summary.taskId] = summary;
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: state.board,
						sessions: { ...state.sessions, [summary.taskId]: summary },
						value: null,
					}));
					return { ...result, summary };
				});
				f.sendTaskChatMessage.mockResolvedValue({
					ok: true,
					summary: null,
					terminalDelivery: { status: "accepted_pending_submit_confirmation", reason: null },
				});
				const coordinator = f.create();
				await coordinator.request(
					f.scope,
					taskMainSessionHandoverRequestSchema.parse({
						...request,
						destination: { kind: "new_agent_session", agentId },
					}),
				);
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				assert(record);
				const summary = f.live[record.targetTaskConversationSessionId];
				assert(summary);
				assert(summary.runtimeSessionIncarnationId);
				const runtimeSessionIncarnationId = summary.runtimeSessionIncarnationId;
				expect(record.reportAcceptanceProbe).toBeUndefined();
				const capturedAt = Date.now();
				const hook = {
					workspaceId: f.scope.workspaceId,
					taskId: summary.taskId,
					event: "to_in_progress" as const,
					metadata: { source: agentId, hookEventName: "UserPromptSubmit" },
					submittedPromptText: renderTaskMainSessionHandoverReportPrompt(record),
					hookRuntimeSessionIncarnationId: runtimeSessionIncarnationId,
					hookEventDeliveryIdempotencyKey: "report-submission",
					hookEventCapturedAtEpochMs: capturedAt,
				};
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook,
				});
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).not.toBe(
					"awaiting_user_message",
				);
				const processing = {
					...hook,
					submittedPromptText: undefined,
					hookEventDeliveryIdempotencyKey: "report-processing",
					hookEventCapturedAtEpochMs: capturedAt + 1,
					metadata: { source: agentId, hookEventName: "PreToolUse" },
				};
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: { ...processing, hookRuntimeSessionIncarnationId: "obsolete-incarnation" },
				});
				expect(
					(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record
						?.reportCorrelatedProcessingAcceptanceEvidence,
				).toBeUndefined();
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: {
						...hook,
						submittedPromptText: "<task-notification>机器消息</task-notification>",
						hookEventDeliveryIdempotencyKey: "machine-submission",
						hookEventCapturedAtEpochMs: capturedAt + 1,
					},
				});
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: { ...processing, hookEventCapturedAtEpochMs: capturedAt + 2 },
				});
				expect(
					(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record
						?.reportCorrelatedProcessingAcceptanceEvidence,
				).toBeUndefined();
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: { ...hook, hookEventCapturedAtEpochMs: capturedAt + 3 },
				});
				processing.hookEventCapturedAtEpochMs = capturedAt + 4;
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: processing,
				});
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record).toMatchObject({
					status: "awaiting_user_message",
					reportCorrelatedProcessingAcceptanceEvidence: {
						submittedHookEventId: "report-submission",
						processingHookEventId: "report-processing",
					},
				});
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: {
						...hook,
						submittedPromptText: "现在继续主线",
						hookEventDeliveryIdempotencyKey: "human-submission",
						hookEventCapturedAtEpochMs: capturedAt + 5,
					},
				});
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
				await confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks({
					workspacePath: f.scope.workspacePath,
					summary,
					hook: {
						...processing,
						hookEventDeliveryIdempotencyKey: "human-processing",
						hookEventCapturedAtEpochMs: capturedAt + 6,
					},
				});
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
			}),
	);

	it("Codex 连续切主时保留两任前主会话及各自的创建角色", async () =>
		fixture(async (f) => {
			f.live["task-1"] = { ...f.source, agentId: "codex", agentNativeConversationSessionIdentity: undefined };
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: f.live,
				value: null,
			}));
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.sourceAgentId).toBe("codex");
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			const first = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(first?.status).toBe("awaiting_user_message");
			if (!first) throw new Error("缺少首次交接记录");
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: first.targetTaskConversationSessionId,
				promptText: "继续主线",
			});
			await coordinator.request(f.scope, {
				...request,
				expectedMainTaskConversationSessionId: first.targetTaskConversationSessionId,
				requestId: "55555555-5555-4555-8555-555555555555",
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const second = findFixtureTaskCard(state.board).taskMainSessionHandover;
			expect(second?.status).toBe("awaiting_user_message");
			expect(second?.targetTaskConversationSessionId).not.toBe(first.targetTaskConversationSessionId);
			for (const id of ["task-1", first.targetTaskConversationSessionId]) {
				expect(state.sessions[id]?.taskConversationSessionMetadata).toMatchObject({
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionHasHeldMainResponsibility: true,
				});
			}
			expect(state.sessions[first.targetTaskConversationSessionId]?.taskConversationSessionMetadata).toHaveProperty(
				"taskConversationSessionRoleAtCreation",
				"task_collaborator",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("空白 Codex 先固定代际再提交，可信首条 hook 固定身份且迟到旧代际不能覆盖", async () =>
		fixture(async (f) => {
			const originalStart = f.startTaskSession.getMockImplementation();
			assert(originalStart);
			f.startTaskSession.mockImplementationOnce(async (...args) => {
				const started = await originalStart(...args);
				assert(started.summary);
				const summary = {
					...started.summary,
					runtimeSessionIncarnationId: "fresh-incarnation",
					agentNativeConversationSessionIdentity: undefined,
				};
				f.live[summary.taskId] = summary;
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: state.board,
					sessions: f.live,
					value: null,
				}));
				return { ...started, summary };
			});
			f.sendTaskChatMessage.mockImplementationOnce(async (_scope, input) => {
				const before = findFixtureTaskCard(
					(await loadWorkspaceState(f.scope.workspacePath)).board,
				).taskMainSessionHandover;
				assert(before);
				expect(before.reportNativeIdentityCaptureBinding?.runtimeSessionIncarnationId).toBe("fresh-incarnation");
				expect(before.reportAcceptanceProbe).toBeUndefined();
				const identity = {
					sourceAgentId: "codex" as const,
					nativeSessionId: "99999999-9999-4999-8999-999999999999",
					transcriptPath: null,
					observedAt: Date.now(),
				};
				const summary = { ...f.live[input.taskId], agentNativeConversationSessionIdentity: identity };
				await captureTaskMainSessionHandoverReportNativeIdentity({
					workspacePath: f.scope.workspacePath,
					summary,
					identity,
					hookRuntimeSessionIncarnationId: "stale-incarnation",
				});
				expect(
					findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board).taskMainSessionHandover
						?.reportAcceptanceProbe,
				).toBeUndefined();
				f.live[input.taskId] = summary;
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: state.board,
					sessions: f.live,
					value: null,
				}));
				await captureTaskMainSessionHandoverReportNativeIdentity({
					workspacePath: f.scope.workspacePath,
					summary,
					identity,
					hookRuntimeSessionIncarnationId: "fresh-incarnation",
				});
				await captureTaskMainSessionHandoverReportNativeIdentity({
					workspacePath: f.scope.workspacePath,
					summary,
					identity: { ...identity, nativeSessionId: "must-not-overwrite-first-identity" },
					hookRuntimeSessionIncarnationId: "fresh-incarnation",
				});
				return {
					ok: true,
					summary,
					terminalDelivery: { status: "accepted_pending_submit_confirmation", reason: null },
				};
			});
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: { sourceReference: "native-history:first-input", observedAt: Date.now() },
			}));
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(record);
			expect(record.status).toBe("awaiting_user_message");
			expect(record.reportAcceptanceProbe?.nativeSessionId).toBe("99999999-9999-4999-8999-999999999999");
			expect(f.startTaskSession).toHaveBeenCalledOnce();
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it("启动后身份准备暂缺会自动复用同一活体，补证后提交且不再次启动", async () =>
		fixture(async (f) => {
			const originalStart = f.startTaskSession.getMockImplementation();
			assert(originalStart);
			f.startTaskSession.mockImplementationOnce(async (...args) => {
				const result = await originalStart(...args);
				assert(result.summary);
				const summary = mergeSummaryWithFacets(
					{
						...result.summary,
						agentNativeConversationSessionIdentity: undefined,
						runtimeSessionIncarnationId: undefined,
					},
					{ turnOwner: "agent", liveness: "live", userTurnKind: null },
				);
				f.live[summary.taskId] = summary;
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: state.board,
					sessions: f.live,
					value: null,
				}));
				return { ...result, summary };
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			expect(failed.status).toBe("failed");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			f.live[failed.targetTaskConversationSessionId] = {
				...f.live[failed.targetTaskConversationSessionId],
				runtimeSessionIncarnationId: "trusted-startup-incarnation",
			};
			f.advanceRecoveryClock(15_000);
			await coordinator.sweep();
			await coordinator.sweep();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"awaiting_user_message",
			);
			expect(f.startTaskSession).toHaveBeenCalledOnce();
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it("完整复刻先验证独立子身份再切主，首次启动和冷恢复均按子身份寻址", async () =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId: "codex",
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId: "codex",
				},
			};
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: f.live,
				value: null,
			}));
			const implementation = f.prepareNativeFork.getMockImplementation();
			f.prepareNativeFork.mockImplementationOnce(async (input) => {
				const state = await loadWorkspaceState(f.scope.workspacePath);
				expect(findFixtureTaskCard(state.board).mainTaskConversationSessionId).toBeUndefined();
				expect(f.startTaskSession).not.toHaveBeenCalled();
				if (!implementation) throw new Error("缺少原生准备 fixture");
				return await implementation(input);
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: {
					kind: "new_codex_session",
					contextInheritanceMode: "fork_complete_native_conversation",
				},
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const record = findFixtureTaskCard(state.board).taskMainSessionHandover;
			assert(record);
			expect(record.status).toBe("awaiting_user_message");
			expect(state.sessions[record.targetTaskConversationSessionId]).toMatchObject({
				agentNativeConversationSessionIdentity: { nativeSessionId: "88888888-8888-4888-8888-888888888888" },
				taskConversationSessionMetadata: {
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "task-1",
				},
			});
			expect(f.startTaskSession.mock.calls[0][1].priorAgentConversationResumption).toEqual({
				resumptionCause: "main_session_handover_existing_target_resume",
			});
			expect(f.startTaskSession.mock.calls[0][1].terminalAgentModelOverrideSettings).toBeUndefined();
			expect(f.prepareNativeFork).toHaveBeenCalledOnce();
		}));

	it("完整复刻的显式恢复保留上下文方式与原固定凭据，旧目标仍可读取", async () =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId: "codex",
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId: "codex",
				},
			};
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: f.live,
				value: null,
			}));
			f.sendTaskChatMessage.mockResolvedValueOnce({
				ok: true,
				summary: null,
				terminalDelivery: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_codex_session", contextInheritanceMode: "fork_complete_native_conversation" },
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			expect(failed.status).toBe("failed");
			await coordinator.recoverWithNewCodexSession(f.scope, {
				taskId: "task-1",
				expectedHandoverId: failed.handoverId,
				expectedReportDeliveryAttempt: failed.reportDeliveryAttempt,
				requestId: "66666666-6666-4666-8666-666666666666",
				acknowledgePossibleDuplicateReport: true,
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const recovered = findFixtureTaskCard(state.board).taskMainSessionHandover;
			assert(recovered);
			expect(recovered.destination).toMatchObject({ contextInheritanceMode: "fork_complete_native_conversation" });
			expect(recovered.status).toBe("awaiting_user_message");
			expect(f.prepareRecoveryNativeFork).toHaveBeenCalledWith(
				expect.objectContaining({
					frozenReceiptFilePath: failed.nativeForkPreparationReceiptPath,
					sourceSummary: expect.objectContaining({ taskId: failed.targetTaskConversationSessionId }),
				}),
			);
			expect(
				state.sessions[failed.targetTaskConversationSessionId].agentNativeConversationSessionIdentity
					?.nativeSessionId,
			).toBe("88888888-8888-4888-8888-888888888888");
			expect(
				state.sessions[recovered.targetTaskConversationSessionId].agentNativeConversationSessionIdentity
					?.nativeSessionId,
			).toBe("99999999-9999-4999-8999-999999999999");
		}));
});
