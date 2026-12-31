import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpTaskSessionService } from "../../src/acp-client-session/acp-task-session-service";
import { readBacklogTaskStartReadinessOperation } from "../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { loadRuntimeConfig } from "../../src/config/runtime-config";
import type { RuntimeTaskSessionStartRequest, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import {
	isAgentAwaitingModalUserDecision,
	mergeSummaryWithFacets,
	resolveSessionFacets,
} from "../../src/core/session-activity";
import { moveTaskToColumn } from "../../src/core/task-board-mutations";
import { taskClosureRecordSchema } from "../../src/core/task-closure-contract";
import { taskMainSessionHandoverRequestSchema } from "../../src/core/task-main-session-handover-contract";
import { setTaskCardShelvingState } from "../../src/core/task-shelving-state";
import { renderTaskMainSessionHandoverReportPrompt } from "../../src/server/task-main-session-handover-coordinator";
import { MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED } from "../../src/server/task-main-session-handover-start-eligibility";
import { persistCodexNativeDirectInputReadinessReconciliation } from "../../src/state/persist-codex-native-direct-input-readiness-reconciliation";
import { loadWorkspaceState, mutateWorkspaceState, saveWorkspaceState } from "../../src/state/workspace-state";
import { writeTaskClosureOperation } from "../../src/task-closure/task-closure-operation-store";
import { createTaskConversationSessionOperationStore } from "../../src/task-conversation-sessions/task-conversation-session-operation-store";
import * as commandDiscovery from "../../src/terminal/command-discovery";
import type { TerminalSessionManager } from "../../src/terminal/session-manager";
import { createRuntimeApi } from "../../src/trpc/runtime-api";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	findFixtureTaskCard,
	fixture,
	installExistingPeer,
	persistPendingBacklogStart,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

// 真实 Git 和工作区快照可能在并行集成测试中排队，外层预算须覆盖准备、恢复与清理。
describe.sequential("主会话交接的持久控制与会话身份", { timeout: 45_000 }, () => {
	it.each(["backlog", "in_progress", "acp_spawn_failed", "acp_spawn_failed_with_inherited_identity"] as const)(
		"尚不能启动的 %s 任务在切主前拒绝",
		async (scenario) =>
			fixture(async (f) => {
				const columnId = scenario === "backlog" ? "backlog" : "in_progress";
				const acpSpawnFailed =
					scenario === "acp_spawn_failed" || scenario === "acp_spawn_failed_with_inherited_identity";
				if (acpSpawnFailed) {
					f.live[f.source.taskId] = mergeSummaryWithFacets(
						{
							...f.live[f.source.taskId],
							agentId: "omp",
							sessionTransport: "acp_stdio_subprocess",
							agentNativeConversationSessionIdentity:
								scenario === "acp_spawn_failed_with_inherited_identity"
									? {
											sourceAgentId: "omp",
											nativeSessionId: "inherited-id",
											observedAt: 1,
											transcriptPath: null,
										}
									: null,
						},
						{ turnOwner: "user", liveness: "failed", userTurnKind: "error" },
					);
				}
				await persistPendingBacklogStart(f, acpSpawnFailed);
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: {
						...state.board,
						columns: state.board.columns.map((column) => ({
							...column,
							cards: column.id === columnId ? f.board.columns[0].cards : [],
						})),
					},
					sessions: { ...state.sessions, ...f.live },
					value: null,
				}));
				const coordinator = f.create();
				await expect(coordinator.request(f.scope, request)).rejects.toThrow(/请先.*Backlog 启动/);
				const status = await coordinator.getStatus(f.scope, request);
				expect(status.record).toBeNull();
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}),
	);

	it.each(["existing_live_peer", "shelved_new_target"] as const)(
		"旧交接恢复先核验资格，再复用或停止接任会话（%s）",
		async (scenario) =>
			fixture(async (f) => {
				const peer = scenario === "existing_live_peer" ? installExistingPeer(f, "claude") : undefined;
				const coordinator = f.create();
				f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟旧运行时中断" });
				await coordinator.request(
					f.scope,
					peer
						? {
								...request,
								destination: {
									kind: "existing_agent_session",
									agentId: "claude",
									taskConversationSessionId: peer.taskId,
								},
							}
						: request,
				);
				await coordinator.sweep();
				const failed = (await coordinator.getStatus(f.scope, request)).record;
				expect(failed).toMatchObject({ status: "failed", reportDeliveryStartedAt: null });
				assert(failed);
				const targetId = failed.targetTaskConversationSessionId;
				const reserved = (await loadWorkspaceState(f.scope.workspacePath)).sessions[targetId];
				f.live[targetId] = mergeSummaryWithFacets(
					{ ...reserved, pid: 123, startedAt: 2 },
					{
						turnOwner: "user",
						liveness: "live",
						userTurnKind: "review",
					},
				);
				f.liveProcessSessionIds.add(targetId);
				if (peer) await persistPendingBacklogStart(f, false);
				else
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: setTaskCardShelvingState(state.board, f.source.taskId, true).board,
						value: null,
					}));
				await coordinator.retry(f.scope, request);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, request)).record).toMatchObject({
					status: "failed",
					errorMessage: expect.stringContaining(peer ? "请先完成 Backlog 启动" : "请先取消搁置"),
				});
				expect(f.startTaskSession).toHaveBeenCalledOnce();
				expect(f.manager.stopTaskSession).not.toHaveBeenCalled();
				expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
				if (!peer) {
					expect((await coordinator.getStatus(f.scope, request)).record?.automaticRecovery?.classification).toBe(
						"human_decision_required",
					);
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: setTaskCardShelvingState(state.board, f.source.taskId, false).board,
						value: null,
					}));
					await coordinator.retry(f.scope, request);
					await coordinator.sweep();
					expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
				}
			}),
	);

	it.each(["retry", "stop_during_probe"] as const)(
		"原 Backlog 执行代次已更换时核验旧交接重试（%s）",
		async (scenario) =>
			fixture(async (f) => {
				const coordinator = f.create();
				f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟旧运行时中断" });
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				await persistPendingBacklogStart(f, true);
				const operation = await readBacklogTaskStartReadinessOperation(f.scope.workspaceId, f.source.taskId, 1);
				assert(operation?.launchingSessionSnapshot);
				const source = {
					...f.live[f.source.taskId],
					runtimeSessionIncarnationId: globalThis.crypto.randomUUID(),
				};
				f.live[source.taskId] = source;
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: state.board,
					sessions: { ...state.sessions, [source.taskId]: source },
					value: null,
				}));
				await coordinator.retry(f.scope, request);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, request)).record).toMatchObject({
					status: "failed",
					automaticRecovery: {
						classification: "execution_prohibited",
						reason: MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED,
					},
				});
				await expect(coordinator.retry(f.scope, request)).rejects.toThrow(
					MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED,
				);
				f.hasConfirmedTurnCompletion.mockResolvedValue(true);
				expect((await coordinator.getStatus(f.scope, request)).recoveryAvailability).toMatchObject({
					canRetryUndeliveredReport: true,
					canRecreateAgentSession: false,
					blockReason: "已核对原启动，可重试原交接。",
				});
				if (scenario === "stop_during_probe")
					f.hasConfirmedTurnCompletion.mockImplementationOnce(async () => {
						await coordinator.pauseForExplicitStop(f.scope.workspaceId, source.taskId);
						return true;
					});
				await coordinator.retry(f.scope, request);
				await coordinator.sweep();
				if (scenario === "stop_during_probe") {
					expect((await coordinator.getStatus(f.scope, request)).record).toMatchObject({
						status: "failed",
						automaticRecovery: { evidenceFingerprint: "explicit-user-stop" },
					});
					expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
					return;
				}
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, request)).record).toMatchObject({
					status: "awaiting_user_message",
					verifiedBacklogLaunchOperationId: operation.review.operationId,
				});
				expect(f.hasConfirmedTurnCompletion).toHaveBeenLastCalledWith({
					workspaceId: f.scope.workspaceId,
					taskIncarnationCreatedAtEpochMs: 1,
					taskConversationSessionId: source.taskId,
					runtimeSessionIncarnationId: operation.launchingSessionSnapshot.runtimeSessionIncarnationId,
					agentId: "claude",
					capturedAtOrAfterEpochMs: 1,
				});
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
				expect(await readBacklogTaskStartReadinessOperation(f.scope.workspaceId, source.taskId, 1)).toEqual(
					operation,
				);
			}),
	);

	it.each([
		"fresh",
		"existing_acp",
		"retry",
		"original_cold",
		"original_acp_exited",
		"report_unknown",
		"former_main_resumes",
		"former_main_reopens",
		"explicit_stop_resume",
		"stop_at_spawn",
		"binding_changed_at_spawn",
	] as const)("真实启动入口在 Backlog 原回执待核验时处理交接（%s）", async (scenario) =>
		fixture(async (f) => {
			if (scenario === "original_acp_exited")
				f.live[f.source.taskId] = {
					...f.source,
					agentId: "omp",
					sessionTransport: "acp_stdio_subprocess",
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "omp",
						nativeSessionId: "same-session-id",
						observedAt: 1,
						transcriptPath: null,
					},
				};
			await persistPendingBacklogStart(f, true);
			if (scenario === "original_cold") f.live[f.source.taskId] = { ...f.live[f.source.taskId], startedAt: null };
			if (scenario === "original_acp_exited") {
				const original = f.live[f.source.taskId];
				assert(original.agentNativeConversationSessionIdentity);
				f.live[f.source.taskId] = {
					...original,
					agentNativeConversationSessionIdentity: {
						...original.agentNativeConversationSessionIdentity,
						observedAt: 2,
					},
				};
			}
			const binaryAvailability = vi.spyOn(commandDiscovery, "isBinaryAvailableOnPath").mockReturnValue(true);
			onTestFinished(() => binaryAvailability.mockRestore());
			const peer = scenario === "existing_acp" ? installExistingPeer(f, "omp", "acp_stdio_subprocess") : undefined;
			const handoverRequest = peer
				? {
						...request,
						destination: {
							kind: "existing_agent_session" as const,
							agentId: "omp" as const,
							taskConversationSessionId: peer.taskId,
						},
					}
				: request;
			const coordinator = f.create();
			const fakeLaunch = f.startTaskSession.getMockImplementation();
			assert(fakeLaunch);
			const spawn =
				(transport: "pty_terminal" | "acp_stdio_subprocess") =>
				async (
					input: RuntimeTaskSessionStartRequest & {
						beforeAgentProcessLaunch?: (summary: RuntimeTaskSessionSummary) => Promise<void>;
						revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
					},
				) => {
					if (scenario === "stop_at_spawn")
						await coordinator.pauseForExplicitStop(f.scope.workspaceId, input.taskId);
					if (scenario === "binding_changed_at_spawn") {
						await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
							board: {
								...state.board,
								columns: state.board.columns.map((column) => ({
									...column,
									cards: column.cards.map((card) => ({
										...card,
										mainTaskConversationSessionId: f.source.taskId,
									})),
								})),
							},
							value: null,
						}));
					}
					await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch?.();
					assert(input.beforeAgentProcessLaunch);
					await input.beforeAgentProcessLaunch(f.live[input.taskId] ?? f.source);
					return (await fakeLaunch(f.scope, { ...input, requestedAgentSessionTransport: transport })).summary;
				};
			const terminalStart = vi.fn(spawn("pty_terminal"));
			const acpStart = vi.fn(spawn("acp_stdio_subprocess"));
			const api = createRuntimeApi({
				getActiveWorkspaceId: () => f.scope.workspaceId,
				loadScopedRuntimeConfig: () => loadRuntimeConfig(f.scope.workspacePath),
				setActiveRuntimeConfig: vi.fn(),
				getScopedTerminalManager: async () =>
					({ ...f.manager, startTaskSession: terminalStart }) as unknown as TerminalSessionManager,
				getScopedAcpTaskSessionService: async () =>
					({ ...f.acp, startTaskSession: acpStart }) as unknown as AcpTaskSessionService,
				resolveInteractiveShellCommand: vi.fn(),
				runCommand: vi.fn(),
				getUpdateStatus: vi.fn(),
				runUpdateNow: vi.fn(),
			});
			if (scenario === "retry") {
				f.startTaskSession.mockResolvedValueOnce({
					ok: false,
					summary: null,
					error: "Backlog 必须通过 taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress。",
				});
			}
			f.startTaskSession.mockImplementation(async (scope, input, context) => {
				expect(await api.startTaskSession(scope, input)).toMatchObject({
					ok: false,
					error: expect.stringContaining("taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress"),
				});
				return await api.startTaskSession(scope, input, undefined, undefined, context);
			});
			await coordinator.request(f.scope, handoverRequest);
			await coordinator.sweep();
			if (scenario === "retry") {
				const failed = (await coordinator.getStatus(f.scope, request)).record;
				expect(failed?.status).toBe("failed");
				await coordinator.retry(f.scope, request);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, request)).record?.targetTaskConversationSessionId).toBe(
					failed?.targetTaskConversationSessionId,
				);
			}
			await coordinator.sweep();
			const status = (await coordinator.getStatus(f.scope, request)).record;
			if (scenario === "stop_at_spawn" || scenario === "binding_changed_at_spawn") {
				expect(status).toMatchObject({
					status: "failed",
					errorMessage: expect.stringMatching(/已停止|已 Stop|已改变/),
				});
				expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
				return;
			}
			expect(status?.status, status?.errorMessage ?? undefined).toBe("awaiting_user_message");
			expect(terminalStart).toHaveBeenCalledTimes(peer ? 0 : 1);
			expect(acpStart).toHaveBeenCalledTimes(peer ? 1 : 0);
			expect(peer ? acpStart : terminalStart).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: "",
					priorAgentConversationResumption: peer
						? expect.objectContaining({ resumptionCause: expect.any(String) })
						: undefined,
				}),
				...(peer ? [] : [expect.anything()]),
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			assert(status);
			const reopening = scenario === "former_main_reopens";
			const resumeTargetId =
				scenario === "former_main_resumes" || reopening ? f.source.taskId : status.targetTaskConversationSessionId;
			f.liveProcessSessionIds.delete(resumeTargetId);
			if (scenario === "report_unknown" || scenario === "former_main_resumes" || reopening) {
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => {
					const board = reopening ? moveTaskToColumn(state.board, f.source.taskId, "review").board : state.board;
					return {
						board: {
							...board,
							columns: board.columns.map((column) => ({
								...column,
								cards: column.cards.map((card) => ({
									...card,
									taskClosureSummary: reopening
										? taskClosureRecordSchema.parse({
												closureRequestId: globalThis.crypto.randomUUID(),
												taskIdentity: {
													workspaceId: f.scope.workspaceId,
													taskId: card.id,
													taskIncarnationCreatedAtEpochMs: card.createdAt,
												},
												details: { outcome: "closure_outcome_unspecified" },
												recordedAtEpochMs: Date.now(),
												actor: {},
												eventKind: "closed",
												previousClosureRequestId: null,
												isCurrentlyClosed: true,
												archiveManifest: {
													archiveDirectory: "",
													headCommit: null,
													persistentHeadReference: null,
													verifiedAtEpochMs: null,
													availability: "historical_artifacts_unavailable",
													preservedFileCount: 0,
													selectedArtifactRelativePaths: [],
												},
											})
										: undefined,
									mainTaskConversationSessionId: resumeTargetId,
									taskMainSessionHandover: {
										...status,
										status:
											scenario === "report_unknown"
												? ("failed" as const)
												: reopening
													? ("awaiting_user_message" as const)
													: ("completed" as const),
										targetTaskConversationSessionId: resumeTargetId,
									},
								})),
							})),
						},
						value: null,
					};
				});
			}
			const beforeResume = vi.fn(async () => {});
			const resumeRequest = {
				taskId: f.source.taskId,
				prompt: "原始需求",
				baseRef: "main",
				...(reopening
					? { priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" as const } }
					: {}),
			};
			const explicitlyStopped = scenario === "explicit_stop_resume" || reopening;
			const stopStore = createTaskConversationSessionOperationStore();
			if (explicitlyStopped) {
				await coordinator.pauseForExplicitStop(f.scope.workspaceId, resumeTargetId);
				await stopStore.recordExplicitStopMarkers(f.scope, [f.source.taskId, resumeTargetId]);
				expect((await coordinator.getStatus(f.scope, request)).record?.automaticRecovery?.classification).toBe(
					"execution_prohibited",
				);
				expect(await api.startTaskSession(f.scope, resumeRequest, beforeResume)).toMatchObject({
					ok: false,
					error: expect.stringContaining("Backlog"),
				});
			}
			let closureOperationId: string | undefined;
			if (reopening) {
				const reopened = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
					.flatMap((column) => column.cards)
					.find((entry) => entry.id === f.source.taskId);
				assert(reopened?.taskClosureSummary);
				const closure = reopened.taskClosureSummary;
				closureOperationId = globalThis.crypto.randomUUID();
				const intent = TASK_MUTATION_INTENT_FOR_TEST_FIXTURE;
				const operationRequest = { taskId: f.source.taskId, reopeningRequestId: closureOperationId };
				await writeTaskClosureOperation({
					schemaVersion: 1,
					taskIdentity: closure.taskIdentity,
					workspacePath: f.scope.workspacePath,
					sourceWorktreePath: null,
					sourceBoardColumnId: "trash",
					sourceTaskUpdatedAtEpochMs: reopened.updatedAt,
					request: { taskId: f.source.taskId },
					intent,
					progress: {
						closureRequestId: closureOperationId,
						phase: "cancelled",
						lastError: null,
						attemptCount: 0,
						nextRetryAtEpochMs: null,
						recoveryCondition: null,
					},
					archiveManifest: closure.archiveManifest,
					closureRecord: closure,
					lastAttemptRuntimeInstanceId: null,
					lastRecoveryProbeFingerprint: null,
					reopening: {
						request: operationRequest,
						reopeningRequestId: closureOperationId,
						intent,
						phase: "resuming_session",
						sourceTaskUpdatedAtEpochMs: reopened.updatedAt,
						startedAtEpochMs: reopened.updatedAt,
						lastError: null,
					},
				});
				expect(
					await api.startTaskSession(f.scope, resumeRequest, beforeResume, undefined, {
						kind: "reopen_from_done",
						closureOperationId,
					}),
				).toMatchObject({ ok: false });
				expect(
					await stopStore.clearExplicitStopMarkersIfObservationUnchanged(
						f.scope,
						[f.source.taskId, resumeTargetId],
						await stopStore.observeExplicitStopMarkerVersion(f.scope),
					),
				).toBe(true);
			}
			const resume = await api.startTaskSession(
				f.scope,
				resumeRequest,
				beforeResume,
				undefined,
				closureOperationId
					? { kind: "reopen_from_done", closureOperationId }
					: explicitlyStopped
						? { kind: "explicit_resume" }
						: undefined,
			);
			expect(resume).toMatchObject({ ok: true, summary: { taskId: resumeTargetId } });
			expect(beforeResume).toHaveBeenCalledOnce();
			expect(peer ? acpStart : terminalStart).toHaveBeenCalledTimes(2);
			if (reopening)
				expect(terminalStart.mock.lastCall?.[0]).toMatchObject({
					taskId: f.source.taskId,
					priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" as const },
					prompt: "",
				});
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			if (explicitlyStopped)
				expect((await stopStore.read(f.scope)).explicitlyStoppedSessionIds).not.toContain(resumeTargetId);
			expect(await readBacklogTaskStartReadinessOperation(f.scope.workspaceId, f.source.taskId, 1)).toMatchObject({
				review: { phase: "waiting_for_evidence" },
				startRequested: true,
			});
		}),
	);

	it("状态补证与校正在浏览器关闭时仍落盘，历史活动与回合不变，所有输入门禁读取同一分类", async () =>
		fixture(async (f) => {
			const before = mergeSummaryWithFacets(
				{
					...f.source,
					agentId: "codex",
					pid: 123,
					runtimeSessionIncarnationId: "77777777-7777-4777-8777-777777777777",
					agentResponseGenerationTurnSequence: 2,
					agentNativeConversationSessionIdentity: {
						...f.source.agentNativeConversationSessionIdentity,
						nativeSessionId: "11111111-1111-4111-8111-111111111111",
						transcriptPath: null,
						observedAt: 1,
						sourceAgentId: "codex",
					},
					codexNativeSessionControlEndpoint: {
						workspaceId: f.scope.workspaceId,
						conversationSessionId: "task-1",
						runtimeSessionIncarnationId: "77777777-7777-4777-8777-777777777777",
						socketPath: "/isolated/control.sock",
					},
					lastAgentConversationUserHandoffObservation: {
						observedAtMs: 123,
						signalConfidence: "harness_turn_complete",
						turnSequence: 2,
					},
				},
				{ turnOwner: "user", liveness: "live", userTurnKind: "needs_input" },
			);
			f.live["task-1"] = { ...before, updatedAt: before.updatedAt + 1000, lastOutputAt: 2000 };
			const progress = {
				evidenceFingerprint: "same-evidence",
				attemptCount: 1,
				lastAttemptAtMs: Date.now(),
				nextCheckAtMs: Date.now() + 15000,
				recheckCondition: "端点恢复后自动重验",
			};
			const input = {
				workspaceId: f.scope.workspaceId,
				summaryBeforeRead: before,
				getCurrentSummary: () => f.live["task-1"],
			};
			expect(await persistCodexNativeDirectInputReadinessReconciliation({ ...input, change: { progress } })).toBe(
				true,
			);
			expect(
				(await loadWorkspaceState(f.scope.workspacePath)).sessions["task-1"]
					.codexNativeDirectInputReadinessReconciliation,
			).toEqual(progress);
			const savedProgress = await loadWorkspaceState(f.scope.workspacePath);
			await saveWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: savedProgress.board,
				sessions: { ...savedProgress.sessions, "task-1": before },
				expectedRevision: savedProgress.revision,
			});
			expect(
				(await loadWorkspaceState(f.scope.workspacePath)).sessions["task-1"]
					.codexNativeDirectInputReadinessReconciliation,
			).toEqual(progress);
			expect(
				await persistCodexNativeDirectInputReadinessReconciliation({
					...input,
					change: {
						observation: {
							nativeSessionId: "11111111-1111-4111-8111-111111111111",
							observedAtMs: Date.now(),
						},
					},
				}),
			).toBe(true);
			const corrected = (await loadWorkspaceState(f.scope.workspacePath)).sessions["task-1"];
			expect(isAgentAwaitingModalUserDecision(resolveSessionFacets(corrected))).toBe(false);
			expect(corrected.lastAgentConversationUserHandoffObservation).toEqual(
				before.lastAgentConversationUserHandoffObservation,
			);
			expect(corrected.lastEffectiveAgentConversationActivityObservation).toEqual(
				before.lastEffectiveAgentConversationActivityObservation,
			);
			expect(corrected.agentConversationPromptSubmissionAcceptance).toEqual(
				before.agentConversationPromptSubmissionAcceptance,
			);
			expect(corrected.agentResponseGenerationTurnSequence).toBe(2);
			f.live["task-1"] = corrected;
			expect((await f.create().prepare(f.scope, { taskId: "task-1" })).busyTaskConversationSessionIds).toEqual([]);
			f.live["task-1"] = { ...before, userTurnKind: "permission" };
			expect(await persistCodexNativeDirectInputReadinessReconciliation({ ...input, change: { progress } })).toBe(
				false,
			);
		}));

	it.each(["wait_until_ready", "interrupt_blocking_sessions"] as const)(
		"已受理 %s 可中断新增的阻塞，旧确认不覆盖新输入，也不创建第二个目标",
		async (strategy) =>
			fixture(async (f) => {
				const id = f.source.taskId;
				const c = f.create();
				const initial = await c.request(f.scope, { ...request, busySessionHandoverStrategy: strategy });
				expect(initial.blockingConversationSessions).toEqual([]);
				f.live[id] = mergeSummaryWithFacets(
					{
						...f.source,
						pid: 123,
						runtimeSessionIncarnationId: "busy-main",
						agentResponseGenerationTurnSequence: 1,
					},
					{ turnOwner: "agent", liveness: "live", userTurnKind: null },
				);
				f.liveProcessSessionIds.add(id);
				const stopped = vi.fn(async (sessionId: string) => {
					f.liveProcessSessionIds.delete(sessionId);
					f.live[sessionId] = mergeSummaryWithFacets(
						{ ...f.live[sessionId], pid: null },
						{ turnOwner: "user", liveness: "exited", userTurnKind: "review" },
					);
				});
				f.manager.forceStopTaskSession = stopped;
				await c.sweep();
				const accepted = await c.getStatus(f.scope, { taskId: id });
				const input = {
					taskId: id,
					expectedHandoverId: request.requestId,
					expectedTaskIncarnationCreatedAtEpochMs: 1,
					confirmedInterruptionFingerprints:
						accepted.blockingConversationSessions?.map((entry) => entry.interruptionFingerprint ?? "") ?? [],
				};
				expect(input.confirmedInterruptionFingerprints).toHaveLength(1);
				await expect(c.interrupt(f.scope, { ...input, expectedHandoverId: "other" })).rejects.toMatchObject({
					code: "CONFLICT",
				});
				f.live[id] = {
					...f.live[id],
					agentResponseGenerationTurnSequence: (f.live[id].agentResponseGenerationTurnSequence ?? 0) + 1,
				};
				await expect(c.interrupt(f.scope, input)).rejects.toMatchObject({ code: "CONFLICT" });
				expect(stopped).not.toHaveBeenCalled();
				const latest = await c.getStatus(f.scope, { taskId: id });
				input.confirmedInterruptionFingerprints =
					latest.blockingConversationSessions?.map((entry) => entry.interruptionFingerprint ?? "") ?? [];
				await Promise.all([c.interrupt(f.scope, input), c.interrupt(f.scope, input)]);
				await c.sweep();
				await c.sweep();
				expect(stopped).toHaveBeenCalledExactlyOnceWith(id);
				expect(f.startTaskSession).toHaveBeenCalledOnce();
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
				expect((await c.getStatus(f.scope, { taskId: id })).record).toMatchObject({
					handoverId: request.requestId,
					targetTaskConversationSessionId: accepted.record?.targetTaskConversationSessionId,
					status: "awaiting_user_message",
				});
			}),
	);

	it("受理回执不等待整板广播，空闲时没有阻塞会话，广播失败不影响接任", async () =>
		fixture(async (f) => {
			let released = false;
			let release!: () => void;
			f.broadcastState
				.mockImplementationOnce(
					() =>
						new Promise<void>((resolve) => {
							release = resolve;
							released = true;
						}),
				)
				.mockRejectedValue(new Error("广播失败"));
			const c = f.create();
			const response = await c.request(f.scope, request);
			expect(response.blockingConversationSessions).toEqual([]);
			await vi.waitFor(() => expect(released).toBe(true));
			release();
			await c.sweep();
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it("预览分别解释生成、明确待答与状态待核验", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			for (const [userTurnKind, reason] of [
				[null, "generating"],
				["question", "awaiting_explicit_user_decision"],
				["needs_input", "awaiting_state_verification"],
			] as const) {
				f.live["task-1"] = mergeSummaryWithFacets(f.source, {
					turnOwner: userTurnKind === null ? "agent" : "user",
					liveness: "live",
					userTurnKind,
				});
				expect(await coordinator.prepare(f.scope, { taskId: "task-1" })).toMatchObject({
					blockingConversationSessions: [{ taskConversationSessionId: "task-1", reason }],
				});
			}
		}));

	it("进程已退出也不把未决权限当作普通待审放行", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "permission",
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(
				(await coordinator.prepare(f.scope, { taskId: "task-1" })).blockingConversationSessions?.[0].reason,
			).toBe("awaiting_explicit_user_decision");
		}));

	it.each(["naturally_ready", "new_user_turn"] as const)("中断落盘期间变为 %s 时不误停会话", async (change) =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{
					...f.source,
					pid: 123,
					runtimeSessionIncarnationId: "same-process",
					agentResponseGenerationTurnSequence: 1,
				},
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async () => {});
			f.manager.forceStopTaskSession = forceStop;
			let changed = false;
			f.broadcastState.mockImplementation(async () => {
				if (changed) return;
				const record = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
					.flatMap((column) => column.cards)
					.find((card) => card.id === "task-1")?.taskMainSessionHandover;
				if (record?.blockingSessionInterruptionRequests?.[0].stopAttemptCount === 1) {
					changed = true;
					f.live["task-1"] =
						change === "naturally_ready"
							? mergeSummaryWithFacets(f.live["task-1"], {
									turnOwner: "user",
									liveness: "live",
									userTurnKind: "review",
								})
							: {
									...f.live["task-1"],
									agentResponseGenerationTurnSequence:
										(f.live["task-1"].agentResponseGenerationTurnSequence ?? 0) + 1,
								};
				}
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			expect(forceStop).not.toHaveBeenCalled();
			if (change === "naturally_ready") expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			else {
				expect(f.startTaskSession).not.toHaveBeenCalled();
				expect(
					(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.classification,
				).toBe("execution_prohibited");
			}
		}),
	);

	it.each(["droid", "kiro"] as const)("强制交接允许 %s 原主，中断记录不误用接任会话的 Agent 限制", async (agentId) =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = mergeSummaryWithFacets(
				{
					...f.source,
					agentId,
					pid: 123,
					runtimeSessionIncarnationId: "original-main-process",
					agentNativeConversationSessionIdentity: {
						...f.source.agentNativeConversationSessionIdentity,
						sourceAgentId: agentId,
					},
				},
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async (id: string) => {
				f.liveProcessSessionIds.delete(id);
				f.live[id] = mergeSummaryWithFacets(
					{ ...f.live[id], pid: null },
					{ turnOwner: "user", liveness: "exited", userTurnKind: "review" },
				);
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			expect(forceStop).toHaveBeenCalledExactlyOnceWith("task-1");
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record).toMatchObject({
				blockingSessionInterruptionRequests: [{ agentId, confirmedStoppedAtMs: expect.any(Number) }],
			});
		}),
	);

	it.each(["confirmed", "unknown", "wrong_pid", "throws_after_disconnect"] as const)(
		"ACP 强制交接只接受原进程的退出确认：%s",
		async (confirmation) =>
			fixture(async (f) => {
				assert(f.source.agentNativeConversationSessionIdentity);
				f.live["task-1"] = mergeSummaryWithFacets(
					{
						...f.source,
						agentId: "omp",
						sessionTransport: "acp_stdio_subprocess",
						pid: process.pid,
						runtimeSessionIncarnationId: "original-acp-process",
						agentNativeConversationSessionIdentity: {
							...f.source.agentNativeConversationSessionIdentity,
							sourceAgentId: "omp",
						},
					},
					{ turnOwner: "agent", liveness: "live", userTurnKind: null },
				);
				f.liveProcessSessionIds.add("task-1");
				const disconnectWithoutExit = async () => {
					f.liveProcessSessionIds.delete("task-1");
					f.live["task-1"] = mergeSummaryWithFacets(
						{ ...f.live["task-1"], pid: null },
						{ turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" },
					);
				};
				vi.mocked(f.acp.stopTaskSession).mockImplementation(async () => {
					await disconnectWithoutExit();
					return f.live["task-1"];
				});
				vi.mocked(f.acp.stopTaskSessionForReclamation).mockImplementation(async () => {
					await disconnectWithoutExit();
					if (confirmation === "throws_after_disconnect") throw new Error("断连后退出回执暂不可读");
					return {
						rootPid: confirmation === "wrong_pid" ? process.pid + 1 : process.pid,
						rootProcessExitConfirmed: confirmation !== "unknown",
						usedForcefulEscalation: false,
					};
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					busySessionHandoverStrategy: "interrupt_blocking_sessions",
				});
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				if (confirmation === "confirmed") {
					expect(f.startTaskSession).toHaveBeenCalledTimes(1);
					expect(record?.blockingSessionInterruptionRequests?.[0].confirmedStoppedAtMs).toEqual(
						expect.any(Number),
					);
				} else {
					expect(f.startTaskSession).not.toHaveBeenCalled();
					expect(record?.blockingSessionInterruptionRequests?.[0].confirmedStoppedAtMs).toBeNull();
					expect(record?.automaticRecovery?.classification).toBe("waiting_for_machine_evidence");
					await coordinator.close();
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: state.board,
						sessions: { ...state.sessions, "task-1": f.live["task-1"] },
						value: null,
					}));
					delete f.live["task-1"];
					f.advanceRecoveryClock(15_000);
					const restarted = f.create();
					restarted.start();
					await vi.waitFor(
						async () =>
							expect(
								(await restarted.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery
									?.attemptCount,
							).toBe(2),
						{ timeout: 15_000 },
					);
					expect(f.startTaskSession).not.toHaveBeenCalled();
					const stateAfterRestart = await loadWorkspaceState(f.scope.workspacePath);
					const cardAfterRestart = findFixtureTaskCard(stateAfterRestart.board);
					expect(cardAfterRestart.mainTaskConversationSessionId ?? cardAfterRestart.id).toBe("task-1");
					expect(
						cardAfterRestart.taskMainSessionHandover?.blockingSessionInterruptionRequests?.[0]
							.confirmedStoppedAtMs,
					).toBeNull();
				}
				expect(f.acp.stopTaskSessionForReclamation).toHaveBeenCalledExactlyOnceWith("task-1");
				expect(f.acp.stopTaskSession).not.toHaveBeenCalled();
			}),
	);

	it("强制交接先持久化意图，仅停止双方阻塞会话，原生身份与文件保留", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "codex");
			for (const summary of [f.source, peer]) {
				f.live[summary.taskId] = mergeSummaryWithFacets(
					{ ...summary, pid: 123, runtimeSessionIncarnationId: summary.taskId },
					{
						turnOwner: "agent",
						liveness: "live",
						userTurnKind: null,
					},
				);
				f.liveProcessSessionIds.add(summary.taskId);
			}
			f.live["unselected-peer"] = { ...f.live[peer.taskId], taskId: "unselected-peer" };
			f.liveProcessSessionIds.add("unselected-peer");
			const forceStop = vi.fn(async (id: string) => {
				const persisted = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
					.flatMap((column) => column.cards)
					.find((card) => card.id === "task-1")?.taskMainSessionHandover;
				expect(persisted?.busySessionHandoverStrategy).toBe("interrupt_blocking_sessions");
				expect(
					persisted?.blockingSessionInterruptionRequests?.find((entry) => entry.taskConversationSessionId === id)
						?.stopAttemptCount,
				).toBe(1);
				f.liveProcessSessionIds.delete(id);
				f.live[id] = mergeSummaryWithFacets(
					{ ...f.live[id], pid: null },
					{
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: id === peer.taskId ? "needs_input" : "interrupted",
					},
				);
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			const forcedRequest = {
				...request,
				busySessionHandoverStrategy: "interrupt_blocking_sessions" as const,
				destination: { kind: "existing_codex_session" as const, taskConversationSessionId: peer.taskId },
			};
			await coordinator.request(f.scope, forcedRequest);
			await coordinator.sweep();
			await coordinator.request(f.scope, forcedRequest);
			await coordinator.sweep();
			expect(forceStop.mock.calls.map(([id]) => id)).toEqual(["task-1", peer.taskId]);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
				taskId: peer.taskId,
				priorAgentConversationResumption: {
					resumptionCause: "main_session_handover_existing_target_resume" as const,
				},
				expectedExistingMainSessionHandoverTargetBinding: { nativeSessionId: "selected-exact-native-id" },
			});
			expect(
				(
					await coordinator.getStatus(f.scope, { taskId: "task-1" })
				).record?.blockingSessionInterruptionRequests?.every((entry) => entry.confirmedStoppedAtMs !== null),
			).toBe(true);
			expect(await readFile(join(f.scope.workspacePath, "implementation.txt"), "utf8")).toBe("已经实现的内容\n");
		}));

	it("停止结果未知时有界补证，跨重启确认退出后接续；取消后不再停止或切主", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "same-process" },
				{
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
				},
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async () => {
				throw new Error("停止回执暂不可读");
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			expect(forceStop).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			await coordinator.close();
			f.liveProcessSessionIds.delete("task-1");
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.live["task-1"], pid: null },
				{
					turnOwner: "user",
					liveness: "interrupted",
					userTurnKind: "interrupted",
				},
			);
			f.advanceRecoveryClock(15_000);
			const recovered = f.create();
			await f.startAndWaitForRecovery(recovered);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(forceStop).toHaveBeenCalledTimes(1);
		}));

	it("强制交接停止失败保留原绑定，外部 Stop 后禁止恢复", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "same-process" },
				{
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
				},
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async () => {
				throw new Error("停止失败");
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			await coordinator.pauseForExplicitStop(f.scope.workspaceId, "task-1");
			f.advanceRecoveryClock(60_000);
			await coordinator.sweep();
			expect(forceStop).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			const card = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
				.flatMap((column) => column.cards)
				.find((card) => card.id === "task-1");
			expect(card?.mainTaskConversationSessionId ?? card?.id).toBe("task-1");
		}));

	it("停止补证三次后耗尽预算，取消后即使证据恢复也不再切主", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "same-process" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async () => {
				throw new Error("退出证据未知");
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			for (let index = 0; index < 3; index++) {
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
			}
			expect(forceStop).toHaveBeenCalledTimes(3);
			expect(
				(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.nextAttemptAt,
			).toBeNull();
			await coordinator.cancel(f.scope, { taskId: "task-1" });
			f.liveProcessSessionIds.delete("task-1");
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.live["task-1"], pid: null },
				{ turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" },
			);
			f.advanceRecoveryClock(15_000);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record).toMatchObject({
				status: "cancelled",
				errorMessage: null,
			});
		}));

	it.each([
		["codex", 0],
		["claude", 0],
		["omp", 0],
		["codex", 1],
		["claude", 1],
		["omp", 1],
	] as const)(
		"%s 来源在停止前自然就绪时，完成边界缺证继续自动补证（持久尝试次数=%s）",
		async (agentId, persistedStopAttemptCountBeforeNaturalReadiness) =>
			fixture(async (f) => {
				assert(f.source.agentNativeConversationSessionIdentity);
				f.live["task-1"] = mergeSummaryWithFacets(
					{
						...f.source,
						agentId,
						pid: 123,
						runtimeSessionIncarnationId: "naturally-completing-process",
						agentNativeConversationSessionIdentity: {
							...f.source.agentNativeConversationSessionIdentity,
							sourceAgentId: agentId,
						},
					},
					{ turnOwner: "agent", liveness: "live", userTurnKind: null },
				);
				f.liveProcessSessionIds.add("task-1");
				const forceStop = vi.fn(async () => {});
				f.manager.forceStopTaskSession = forceStop;
				f.broadcastState.mockImplementation(async () => {
					const record = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
						.flatMap((column) => column.cards)
						.find((card) => card.id === "task-1")?.taskMainSessionHandover;
					if (
						record?.blockingSessionInterruptionRequests?.[0].stopAttemptCount !==
						persistedStopAttemptCountBeforeNaturalReadiness
					)
						return;
					f.live["task-1"] = mergeSummaryWithFacets(f.live["task-1"], {
						turnOwner: "user",
						liveness: "live",
						userTurnKind: "review",
					});
				});
				const prepareNativeFork = agentId === "codex" ? f.prepareNativeFork : f.prepareTranscriptNativeFork;
				prepareNativeFork.mockRejectedValueOnce(
					new Error(
						agentId === "codex" ? "等待来源最后一个原生回合完整结束，未创建分支。" : "原生历史包含不完整记录",
					),
				);
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					busySessionHandoverStrategy: "interrupt_blocking_sessions",
					destination: {
						kind: "new_agent_session",
						agentId,
						contextInheritanceMode: "fork_complete_native_conversation",
					},
				});
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(forceStop).not.toHaveBeenCalled();
				expect(record?.blockingSessionInterruptionRequests?.[0]).toMatchObject({
					stopAttemptCount: persistedStopAttemptCountBeforeNaturalReadiness,
					confirmedStoppedAtMs: null,
				});
				expect(record?.automaticRecovery?.classification).toBe("waiting_for_machine_evidence");
				expect(record?.errorMessage).not.toContain("改选");
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
				expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			}),
	);

	it("强制中断后缺完成边界时要求改选材料，保留上下文选择与历史", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{
					...f.source,
					agentId: "codex",
					pid: 123,
					runtimeSessionIncarnationId: "same-process",
					agentNativeConversationSessionIdentity: {
						...f.source.agentNativeConversationSessionIdentity,
						nativeSessionId: "11111111-1111-4111-8111-111111111111",
						transcriptPath: null,
						observedAt: 1,
						sourceAgentId: "codex",
					},
				},
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			f.manager.forceStopTaskSession = vi.fn(async () => {
				f.liveProcessSessionIds.delete("task-1");
				f.live["task-1"] = mergeSummaryWithFacets(
					{ ...f.live["task-1"], pid: null },
					{ turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" },
				);
			});
			f.prepareNativeFork.mockRejectedValue(new Error("等待来源最后一个原生回合完整结束，未创建分支。"));
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				busySessionHandoverStrategy: "interrupt_blocking_sessions",
				destination: { kind: "new_codex_session", contextInheritanceMode: "fork_complete_native_conversation" },
			});
			await coordinator.sweep();
			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(record?.automaticRecovery?.classification).toBe("human_decision_required");
			expect(record?.errorMessage).toContain("改选全新上下文＋交接材料");
			expect(record?.destination).toMatchObject({ contextInheritanceMode: "fork_complete_native_conversation" });
			expect(f.startTaskSession).not.toHaveBeenCalled();
		}));

	it.each(["claude", "omp"] as const)(
		"强制中断 %s 后没有完整回合证明时，不把整行 JSON 当作完成边界",
		async (agentId) =>
			fixture(async (f) => {
				assert(f.source.agentNativeConversationSessionIdentity);
				f.live["task-1"] = mergeSummaryWithFacets(
					{
						...f.source,
						agentId,
						pid: 123,
						runtimeSessionIncarnationId: "same-process",
						agentNativeConversationSessionIdentity: {
							...f.source.agentNativeConversationSessionIdentity,
							sourceAgentId: agentId,
						},
					},
					{ turnOwner: "agent", liveness: "live", userTurnKind: null },
				);
				f.liveProcessSessionIds.add("task-1");
				f.manager.forceStopTaskSession = vi.fn(async () => {
					f.liveProcessSessionIds.delete("task-1");
					f.live["task-1"] = mergeSummaryWithFacets(
						{ ...f.live["task-1"], pid: null },
						{ turnOwner: "user", liveness: "exited", userTurnKind: "review" },
					);
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					busySessionHandoverStrategy: "interrupt_blocking_sessions",
					destination: {
						kind: "new_agent_session",
						agentId,
						contextInheritanceMode: "fork_complete_native_conversation",
					},
				});
				await coordinator.sweep();
				expect(
					(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.classification,
				).toBe("human_decision_required");
				expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}),
	);

	it("冷恢复看不到原活体但原 PID 仍存在时，保持退出未知并等待补证", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.source, pid: process.pid, runtimeSessionIncarnationId: "same-process" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			const forceStop = vi.fn(async () => {
				throw new Error("停止结果未知");
			});
			f.manager.forceStopTaskSession = forceStop;
			const coordinator = f.create();
			await coordinator.request(f.scope, { ...request, busySessionHandoverStrategy: "interrupt_blocking_sessions" });
			await coordinator.sweep();
			const previousAttemptAt =
				(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.lastAttemptAt ?? 0;
			await coordinator.close();
			f.liveProcessSessionIds.delete("task-1");
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.live["task-1"], pid: null },
				{ turnOwner: null, liveness: "none", userTurnKind: null },
			);
			f.advanceRecoveryClock(15_000);
			const recovered = f.create();
			recovered.start();
			await vi.waitFor(
				async () => {
					expect(
						(await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.lastAttemptAt ??
							0,
					).toBeGreaterThan(previousAttemptAt);
				},
				{ timeout: 15_000 },
			);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(forceStop).toHaveBeenCalledTimes(1);
			expect(
				(await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.classification,
			).toBe("waiting_for_machine_evidence");
		}));

	it("Cursor 等待真人时跨重启继续读取精确原生导出，机器报告不能解除等待", async () =>
		fixture(async (f) => {
			const previousConfig = process.env.CURSOR_CONFIG_DIR;
			const previousData = process.env.CURSOR_DATA_DIR;
			const home = process.env.HOME;
			assert(home);
			process.env.CURSOR_CONFIG_DIR = join(home, ".cursor");
			process.env.CURSOR_DATA_DIR = join(home, ".cursor");
			try {
				const coordinator = f.create();
				await coordinator.request(
					f.scope,
					taskMainSessionHandoverRequestSchema.parse({
						...request,
						destination: { kind: "new_agent_session", agentId: "cursor" },
					}),
				);
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				assert(record);
				const target = f.live[record.targetTaskConversationSessionId];
				assert(target?.workspacePath);
				assert(target.agentNativeConversationSessionIdentity);
				const nativeId = target.agentNativeConversationSessionIdentity.nativeSessionId;
				const cwd = await realpath(target.workspacePath);
				const chatDirectory = join(home, ".cursor", "chats", createHash("md5").update(cwd).digest("hex"), nativeId);
				mkdirSync(chatDirectory, { recursive: true });
				writeFileSync(join(chatDirectory, "store.db"), "不打开原始 sqlite");
				writeFileSync(
					join(chatDirectory, "meta.json"),
					JSON.stringify({ hasConversation: true, isSubagent: false }),
				);
				const slug = cwd
					.replace(/[^a-zA-Z0-9]/gu, "-")
					.replace(/-+/gu, "-")
					.replace(/^-+|-+$/gu, "");
				const directory = join(home, ".cursor", "projects", slug, "agent-transcripts", nativeId);
				mkdirSync(directory, { recursive: true });
				const path = join(directory, `${nativeId}.jsonl`);
				const report = `${JSON.stringify({ role: "user", message: { content: [{ type: "text", text: renderTaskMainSessionHandoverReportPrompt(record) }] } })}\n`;
				writeFileSync(path, report);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
				await coordinator.close();
				writeFileSync(
					path,
					report +
						`${JSON.stringify({ role: "user", message: { content: [{ type: "text", text: "现在继续原主线" }] } })}\n`,
				);
				const restarted = f.create();
				restarted.start();
				await expect
					.poll(async () => (await restarted.getStatus(f.scope, { taskId: "task-1" })).record?.status)
					.toBe("completed");
				// 完成记录落盘先于内存 metadata 发布，分别等待两个观察边界。
				await expect
					.poll(
						() =>
							f.live[target.taskId].taskConversationSessionMetadata
								?.taskAutomationSuspendedForMainSessionHandover,
					)
					.toBe(false);
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			} finally {
				if (previousConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
				else process.env.CURSOR_CONFIG_DIR = previousConfig;
				if (previousData === undefined) delete process.env.CURSOR_DATA_DIR;
				else process.env.CURSOR_DATA_DIR = previousData;
			}
		}));
});
