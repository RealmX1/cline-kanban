import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpTaskSessionService } from "../../src/acp-client-session/acp-task-session-service";
import { loadRuntimeConfig } from "../../src/config/runtime-config";
import {
	type RuntimeTaskSessionStartResponse,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../src/core/api-contract";
import { mergeSummaryWithFacets } from "../../src/core/session-activity";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../../src/core/task-message-injection-ledger";
import { fingerprintTaskMainSessionHandoverRecoveryEvidence } from "../../src/server/task-main-session-handover-automatic-recovery";
import { renderTaskMainSessionHandoverReportPrompt } from "../../src/server/task-main-session-handover-coordinator";
import type { prepareTaskMainSessionHandoverTranscriptNativeFork } from "../../src/server/task-main-session-handover-native-fork";
import { resolveTaskMainSessionHandoverForDurableTargetResume } from "../../src/server/task-main-session-handover-start-eligibility";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../../src/state/complete-task-main-session-handover-after-user-message";
import {
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
	savePersistedWorkspaceSessionsById,
} from "../../src/state/workspace-state";
import * as commandDiscovery from "../../src/terminal/command-discovery";
import type { TerminalSessionManager } from "../../src/terminal/session-manager";
import { createRuntimeApi } from "../../src/trpc/runtime-api";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	existingMainSessionHandoverPeerBindingFieldsRevalidatedDuringMaterialPreparation,
	existingPeerAgentIds,
	findFixtureTaskCard,
	fixture,
	installExistingPeer,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

// 真实 Git 和工作区快照可能在并行集成测试中排队，外层预算须覆盖准备、恢复与清理。
describe.sequential("主会话交接的持久控制与会话身份", { timeout: 45_000 }, () => {
	it("原生 Codex 对话在改变责任或停止前拒绝交接", async () =>
		fixture(async (f) => {
			f.live["task-1"] = { ...f.source, agentId: "codex", sessionTransport: "codex_app_server_subprocess" };
			const coordinator = f.create();
			try {
				await expect(coordinator.request(f.scope, request)).rejects.toThrow("暂不支持交接");
				expect(f.live["task-1"]?.sessionTransport).toBe("codex_app_server_subprocess");
			} finally {
				await coordinator.close();
			}
		}));

	it.each(["pty_terminal", "acp_stdio_subprocess"] as const)(
		"旧 %s peer 绑定缺少会话模式时仍按自身 exploratory 模式冷恢复",
		async (sessionTransport) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "omp", sessionTransport);
				f.live[peer.taskId] = { ...peer, taskConversationMode: "exploratory" };
				f.live["task-1"] = mergeSummaryWithFacets(f.source, {
					turnOwner: "agent",
					liveness: "live",
					userTurnKind: null,
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
				});
				await coordinator.close();
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: {
						...state.board,
						columns: state.board.columns.map((column) => ({
							...column,
							cards: column.cards.map((card) => {
								const record = card.taskMainSessionHandover;
								const binding = record?.existingTargetSessionBinding;
								assert(record && binding);
								const legacyBinding = { ...binding };
								delete legacyBinding.taskConversationMode;
								return {
									...card,
									taskMainSessionHandover: {
										...record,
										existingTargetSessionBinding: legacyBinding,
									},
								};
							}),
						})),
					},
					value: null,
				}));
				delete f.live[peer.taskId];
				f.live["task-1"] = f.source;
				const recovered = f.create();
				await f.startAndWaitForRecovery(recovered);
				await recovered.sweep();
				const record = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
				expect(f.live[peer.taskId]?.taskConversationMode).toBe("exploratory");
				expect(f.startTaskSession.mock.calls[0][1].taskConversationMode).toBe("exploratory");
			}),
	);

	it.each(["pty_terminal", "acp_stdio_subprocess"] as const)(
		"%s peer 切主后、启动前会话模式漂移时禁止启动与报告投递",
		async (sessionTransport) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "omp", sessionTransport);
				f.live[peer.taskId] = { ...peer, taskConversationMode: "exploratory" };
				let modeChanged = false;
				f.broadcastState.mockImplementation(async () => {
					const card = findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board);
					if (modeChanged || card.taskMainSessionHandover?.status !== "report_delivery_pending") return;
					modeChanged = true;
					f.live[peer.taskId] = { ...f.live[peer.taskId], taskConversationMode: "operational" };
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
				});
				await coordinator.sweep();
				expect(modeChanged).toBe(true);
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.automaticRecovery?.classification).toBe("execution_prohibited");
				expect(f.startTaskSession).not.toHaveBeenCalled();
				expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			}),
	);

	it.each(
		(["pty_terminal", "acp_stdio_subprocess"] as const).flatMap((sessionTransport) =>
			(["request_mode", "summary_mode_before_spawn"] as const).map((driftStage) => ({
				sessionTransport,
				driftStage,
			})),
		),
	)("真实 runtime 在 $sessionTransport 的 $driftStage 模式漂移时阻止启动", async ({ sessionTransport, driftStage }) =>
		fixture(async (f) => {
			// 只检查启动门禁接线，不依赖宿主装有 Agent；transport 在进程启动点前被替换。
			const binaryAvailability = vi.spyOn(commandDiscovery, "isBinaryAvailableOnPath").mockReturnValue(true);
			onTestFinished(() => binaryAvailability.mockRestore());
			const peer = installExistingPeer(f, "omp", sessionTransport);
			f.live[peer.taskId] = { ...peer, taskConversationMode: "exploratory" };
			const spawnedProcess = vi.fn();
			let runtimeStartResponse: RuntimeTaskSessionStartResponse | undefined;
			const revalidateBeforeSpawning = async (input: {
				revalidateExistingMainSessionHandoverTargetBeforeLaunch?: () => Promise<void>;
			}): Promise<never> => {
				f.live[peer.taskId] = { ...f.live[peer.taskId], taskConversationMode: "operational" };
				assert(input.revalidateExistingMainSessionHandoverTargetBeforeLaunch);
				await input.revalidateExistingMainSessionHandoverTargetBeforeLaunch();
				spawnedProcess();
				throw new Error("会话模式漂移后不应到达进程启动点");
			};
			const terminalStart = vi.fn(revalidateBeforeSpawning);
			const acpStart = vi.fn(revalidateBeforeSpawning);
			const unexpectedServiceAccess = async (): Promise<never> => {
				throw new Error("既有 peer 恢复不应访问其他 Agent 服务");
			};
			const api = createRuntimeApi({
				getActiveWorkspaceId: () => f.scope.workspaceId,
				loadScopedRuntimeConfig: async () => await loadRuntimeConfig(f.scope.workspacePath),
				setActiveRuntimeConfig: vi.fn(),
				getScopedTerminalManager: async () =>
					({ ...f.manager, startTaskSession: terminalStart }) as unknown as TerminalSessionManager,
				getScopedAcpTaskSessionService: async () =>
					({ ...f.acp, startTaskSession: acpStart }) as unknown as AcpTaskSessionService,
				resolveInteractiveShellCommand: () => {
					throw new Error("既有 peer 恢复不应启动交互 shell");
				},
				runCommand: unexpectedServiceAccess,
				getUpdateStatus: vi.fn(),
				runUpdateNow: unexpectedServiceAccess,
			});
			f.startTaskSession.mockImplementationOnce(async (scope, input) => {
				runtimeStartResponse = await api.startTaskSession(scope, {
					...input,
					taskConversationMode: driftStage === "request_mode" ? "operational" : "exploratory",
				});
				return runtimeStartResponse;
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledOnce();
			expect(runtimeStartResponse?.ok).toBe(false);
			expect(runtimeStartResponse?.error).toContain(
				driftStage === "request_mode" ? "固定身份、主绑定或执行资格已改变" : "会话模式或启动设置已改变",
			);
			expect(terminalStart).toHaveBeenCalledTimes(
				driftStage === "summary_mode_before_spawn" && sessionTransport === "pty_terminal" ? 1 : 0,
			);
			expect(acpStart).toHaveBeenCalledTimes(
				driftStage === "summary_mode_before_spawn" && sessionTransport === "acp_stdio_subprocess" ? 1 : 0,
			);
			expect(spawnedProcess).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}),
	);

	it.each(["question", "permission", "plan_review", "needs_input"] as const)(
		"既有 peer 的未决 %s 持久等待，解除后原活体接任",
		async (userTurnKind) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "claude");
				f.liveProcessSessionIds.add(peer.taskId);
				f.live[peer.taskId] = mergeSummaryWithFacets(peer, { turnOwner: "user", liveness: "live", userTurnKind });
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					destination: {
						kind: "existing_agent_session",
						agentId: "claude",
						taskConversationSessionId: peer.taskId,
					},
				});
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"waiting_for_sessions_to_stop",
				);
				expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
				await coordinator.close();
				f.live[peer.taskId] = mergeSummaryWithFacets(peer, {
					turnOwner: "user",
					liveness: "live",
					userTurnKind: "review",
				});
				const recovered = f.create();
				await f.startAndWaitForRecovery(recovered);
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}),
	);

	it.each(existingMainSessionHandoverPeerBindingFieldsRevalidatedDuringMaterialPreparation)(
		"材料准备期间 peer 的 %s 改变会禁止切主和投递",
		async (change) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "omp");
				f.beforeLoadingScopedRuntimeConfig.mockImplementationOnce(async () => {
					const current = f.live[peer.taskId];
					const metadata = current.taskConversationSessionMetadata;
					const identity = current.agentNativeConversationSessionIdentity;
					const launchSettings = metadata?.taskConversationSessionLaunchSettings;
					if (!metadata || !identity || !launchSettings) throw new Error("测试 peer 缺少固定身份或设置");
					if (change === "nativeSessionId")
						f.live[peer.taskId] = {
							...current,
							agentNativeConversationSessionIdentity: {
								...identity,
								nativeSessionId: "changed-native-id",
							},
						};
					else if (change === "workspacePath")
						f.live[peer.taskId] = { ...current, workspacePath: `${f.scope.workspacePath}/changed` };
					else if (change === "sessionTransport")
						f.live[peer.taskId] = { ...current, sessionTransport: "acp_stdio_subprocess" };
					else if (change === "taskConversationMode")
						f.live[peer.taskId] = { ...current, taskConversationMode: "exploratory" };
					else
						f.live[peer.taskId] = {
							...current,
							taskConversationSessionMetadata: {
								...metadata,
								...(change === "ownership"
									? { workspaceTaskId: "other-task" }
									: {
											taskConversationSessionLaunchSettings: {
												...launchSettings,
												startInPlanMode: true,
											},
										}),
							},
						};
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, {
					...request,
					destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
				});
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.automaticRecovery?.classification).toBe("execution_prohibited");
				expect(
					findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board)
						.mainTaskConversationSessionId,
				).toBeUndefined();
				expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}),
	);

	it("A → B → A 允许前主会话按自身原生身份回任", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "codex");
			f.liveProcessSessionIds.add("task-1");
			f.liveProcessSessionIds.add(peer.taskId);
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "codex", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			await coordinator.sweep();
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: peer.taskId,
				promptText: "返回原主线",
			});
			const originalSettings =
				f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings;
			await coordinator.request(f.scope, {
				...request,
				expectedMainTaskConversationSessionId: peer.taskId,
				requestId: "55555555-5555-4555-8555-555555555555",
				destination: { kind: "existing_agent_session", agentId: "claude", taskConversationSessionId: "task-1" },
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
			expect(record?.targetTaskConversationSessionId).toBe("task-1");
			expect(f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionRoleAtCreation).toBe("main");
			expect(f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings).toEqual(
				originalSettings,
			);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("五种候选显示可用性，排除当前主线、By the way 与其他 Task", async () =>
		fixture(async (f) => {
			for (const agentId of existingPeerAgentIds) {
				const peer = installExistingPeer(f, agentId);
				f.live[`peer-${agentId}`] = { ...peer, taskId: `peer-${agentId}` };
			}
			delete f.live["selected-peer"];
			f.live["peer-kimi"] = { ...f.live["peer-kimi"], agentNativeConversationSessionIdentity: undefined };
			const valid = f.live["peer-claude"];
			if (!valid.taskConversationSessionMetadata) throw new Error("测试 peer 缺少归属");
			f.live["by-the-way"] = {
				...valid,
				taskId: "by-the-way",
				taskConversationSessionMetadata: {
					...valid.taskConversationSessionMetadata,
					taskConversationSessionRole: "by_the_way",
				},
			};
			f.live["other-task"] = {
				...valid,
				taskId: "other-task",
				taskConversationSessionMetadata: {
					...valid.taskConversationSessionMetadata,
					workspaceTaskId: "other-task",
				},
			};
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.existingPeerCandidates?.map((entry) => entry.agentId)).toEqual(existingPeerAgentIds);
			expect(preview.existingPeerCandidates?.find((entry) => entry.agentId === "kimi")).toMatchObject({
				available: false,
				unavailableReason: "等待可靠的原生会话身份。",
			});
			await expect(
				coordinator.request(f.scope, {
					...request,
					destination: {
						kind: "existing_agent_session",
						agentId: "codex",
						taskConversationSessionId: valid.taskId,
					},
				}),
			).rejects.toThrow("Agent 与请求不符");
		}));

	it("既有 peer 的显式新建恢复保留 Agent、清除旧绑定并保存旧现场", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "kimi");
			f.liveProcessSessionIds.add(peer.taskId);
			f.sendTaskChatMessage.mockRejectedValueOnce(new Error("原报告提交结果未知"));
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "kimi", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			expect(failed.status).toBe("failed");
			await coordinator.recoverWithNewAgentSession(f.scope, {
				taskId: "task-1",
				expectedHandoverId: failed.handoverId,
				expectedReportDeliveryAttempt: failed.reportDeliveryAttempt,
				requestId: "77777777-7777-4777-8777-777777777777",
				acknowledgePossibleDuplicateReport: true,
			});
			await coordinator.sweep();
			await coordinator.sweep();
			const restored = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(restored);
			expect(restored.status, restored.errorMessage ?? undefined).toBe("awaiting_user_message");
			expect(restored.destination).toEqual({ kind: "new_agent_session", agentId: "kimi" });
			expect(restored.existingTargetSessionBinding).toBeUndefined();
			expect(restored.targetTaskConversationSessionId).not.toBe(peer.taskId);
			const receipt = restored.recoveryReceipts?.[0];
			assert(receipt);
			expect(
				JSON.parse(await readFile(receipt.receiptFilePath, "utf8")).previousHandoverRecord
					.existingTargetSessionBinding,
			).toEqual(failed.existingTargetSessionBinding);
			expect(f.live[peer.taskId].agentNativeConversationSessionIdentity).toEqual(
				peer.agentNativeConversationSessionIdentity,
			);
			expect(f.prepareNativeFork).not.toHaveBeenCalled();
			expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
		}));

	it("既有 peer 的未知投递跨重启只补证，不重发或再次启动", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "claude");
			f.liveProcessSessionIds.add(peer.taskId);
			f.sendTaskChatMessage.mockRejectedValueOnce(new Error("报告回执未知"));
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "claude", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			await coordinator.close();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			f.queryReportAcceptance.mockImplementation(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: { sourceReference: "原 peer 的可信原生用户记录", observedAt: Date.now() },
			}));
			f.advanceRecoveryClock(15_000);
			const recovered = f.create();
			await f.startAndWaitForRecovery(recovered);
			await recovered.sweep();
			expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"awaiting_user_message",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(
				(await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.existingTargetSessionBinding,
			).toEqual(failed.existingTargetSessionBinding);
		}));

	it("既有 peer 切主后启动失败，重启仍只恢复同一原生 ID", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "omp", "acp_stdio_subprocess");
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟连接暂不可用" });
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "omp", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			await coordinator.close();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(failed);
			expect(failed.status).toBe("failed");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			f.advanceRecoveryClock(15_000);
			const recovered = f.create();
			await f.startAndWaitForRecovery(recovered, 20_000);
			await recovered.sweep();
			expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"awaiting_user_message",
			);
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
			for (const [, input] of f.startTaskSession.mock.calls)
				expect(input).toMatchObject({
					taskId: peer.taskId,
					agentId: "omp",
					priorAgentConversationResumption: {
						resumptionCause: "main_session_handover_existing_target_resume" as const,
					},
					expectedExistingMainSessionHandoverTargetBinding: failed.existingTargetSessionBinding,
				});
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
		}));

	it("既有 peer 的显式 Stop 跨协调器重启仍阻止自动接任", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "claude");
			f.liveProcessSessionIds.add(peer.taskId);
			f.live[peer.taskId] = mergeSummaryWithFacets(peer, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_agent_session", agentId: "claude", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			await coordinator.pauseForExplicitStop(f.scope.workspaceId, peer.taskId);
			await coordinator.close();
			f.live[peer.taskId] = mergeSummaryWithFacets(peer, {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			});
			f.advanceRecoveryClock(60_000);
			const recovered = f.create();
			recovered.start();
			await recovered.sweep();
			await recovered.close();
			const record = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(record?.status).toBe("failed");
			expect(record?.automaticRecovery?.classification).toBe("execution_prohibited");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			expect(f.startTaskSession).not.toHaveBeenCalled();
		}));

	it("已有 Codex 仍在生成时等待，随后精确续跑该 peer 而不再创建会话", async () =>
		fixture(async (f) => {
			f.live["task-1"] = {
				...f.source,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "main",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
					taskConversationSessionLaunchSettings: {
						taskAgentPermissionMode: "ask_for_every_tool_use",
						sessionTransport: "pty_terminal",
						terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "own-source-model" },
					},
				},
			};
			const peer = runtimeTaskSessionSummarySchema.parse({
				...f.source,
				taskId: "codex-peer",
				agentId: "codex",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId: "peer-native-identity",
					transcriptPath: null,
					observedAt: 2,
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
					taskConversationSessionLaunchSettings: {
						taskAgentPermissionMode: "ask_for_every_tool_use",
						sessionTransport: "pty_terminal",
						terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "own-peer-model" },
					},
				},
			});
			f.live[peer.taskId] = mergeSummaryWithFacets(peer, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "existing_codex_session", taskConversationSessionId: peer.taskId },
			});
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			f.live[peer.taskId] = mergeSummaryWithFacets(f.live[peer.taskId], {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			});
			await coordinator.sweep();
			await coordinator.sweep();
			expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
				taskId: peer.taskId,
				priorAgentConversationResumption: {
					resumptionCause: "main_session_handover_existing_target_resume" as const,
				},
				taskAgentPermissionMode: "ask_for_every_tool_use",
				terminalAgentModelOverrideSettings: { agentId: "codex", modelId: "own-peer-model" },
			});
			const card = (await loadWorkspaceState(f.scope.workspacePath)).board.columns.flatMap(
				(column) => column.cards,
			)[0];
			expect(card.mainTaskConversationSessionId).toBe(peer.taskId);
			expect(f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionRole).toBe(
				"task_collaborator",
			);
			expect(f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings).toMatchObject({
				taskAgentPermissionMode: "ask_for_every_tool_use",
				terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "own-source-model" },
			});
			expect(f.live[peer.taskId].taskConversationSessionMetadata?.taskConversationSessionRoleAtCreation).toBe(
				"task_collaborator",
			);
		}));

	it.each([false, true])("首次启动前已原子保存双方快照，旧卡权限跟随有效全局值=%s", async (autonomousMode) =>
		fixture(async (f) => {
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) => ({
							...card,
							taskAgentPermissionMode: undefined,
							terminalAgentModelOverrideSettings: { agentId: "claude" as const, modelId: "source-claude-model" },
						})),
					})),
				},
				value: null,
			}));
			const expectedPermission = autonomousMode ? "bypass_all_permission_prompts" : "ask_for_every_tool_use";
			f.startTaskSession.mockImplementationOnce(async (_scope, input) => {
				// 直接检查首次 start 入口之前的落盘态，模拟切主后、写 launch settings 前的崩溃窗口。
				const persisted = await loadWorkspaceState(f.scope.workspacePath);
				const card = persisted.board.columns.flatMap((column) => column.cards)[0];
				expect(card.mainTaskConversationSessionId).toBe(input.taskId);
				expect(persisted.sessions[input.taskId]).toMatchObject({
					startedAt: null,
					agentId: "codex",
					taskConversationSessionMetadata: {
						taskConversationSessionRole: "main",
						taskConversationSessionRoleAtCreation: "task_collaborator",
						taskConversationSessionLaunchSettings: {
							taskAgentPermissionMode: expectedPermission,
							sessionTransport: "pty_terminal",
						},
					},
				});
				expect(persisted.sessions["task-1"].taskConversationSessionMetadata).toMatchObject({
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionRoleAtCreation: "main",
					taskConversationSessionLaunchSettings: {
						taskAgentPermissionMode: expectedPermission,
						terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "source-claude-model" },
					},
				});
				expect(f.live["task-1"].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings).toEqual(
					persisted.sessions["task-1"].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings,
				);
				return { ok: false, summary: null, error: "模拟首次 spawn 前中断" };
			});
			const coordinator = f.create(autonomousMode);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(failed?.status).toBe("failed");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			await coordinator.retry(f.scope, { taskId: "task-1" });
			await coordinator.sweep();
			expect(f.startTaskSession.mock.calls[1][1]).toMatchObject({
				taskId: failed?.targetTaskConversationSessionId,
				taskAgentPermissionMode: expectedPermission,
			});
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
		}),
	);

	it("启动失败后重试复用已保留的目标 session，只投递一次汇报", async () =>
		fixture(async (f) => {
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟 Codex 启动失败" });
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(failed?.status).toBe("failed");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			await coordinator.retry(f.scope, { taskId: "task-1" });
			await coordinator.sweep();
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
			expect(f.startTaskSession.mock.calls[1][1].taskId).toBe(failed?.targetTaskConversationSessionId);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
		}));

	it("投递回执跨重启仍不确定时停止自动重放，并允许用户直接接续", async () =>
		fixture(async (f) => {
			f.sendTaskChatMessage.mockResolvedValueOnce({
				ok: true,
				summary: null,
				terminalDelivery: { status: "accepted_pending_submit_confirmation", reason: null },
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.close();
			const recovered = f.create();
			// 首次写回时补证还未结束。让一次真实状态读取落在这个窗口内，再核验整轮恢复的结果。
			let statusDuringRecovery: string | undefined;
			f.queryReportAcceptance.mockImplementationOnce(async ({ probe }) => {
				statusDuringRecovery = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status;
				return probe;
			});
			await f.startAndWaitForRecovery(recovered, 20_000);
			expect(statusDuringRecovery).toBe("report_delivery_pending");
			expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed");
			await expect(recovered.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("上次投递可能已经发生");
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			const record = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record;
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: record?.targetTaskConversationSessionId as string,
				promptText: "检查交接材料后汇报",
			});
			expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
		}));

	it("并发的不同交接请求只有一个获得主绑定，不重复创建", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			const outcomes = await Promise.allSettled([
				coordinator.request(f.scope, request),
				coordinator.request(f.scope, { ...request, requestId: "44444444-4444-4444-8444-444444444444" }),
			]);
			expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			await coordinator.sweep();
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
		}));

	it("尚无原生身份的旧 Claude 空壳仍能交接，并明确列出材料缺失", async () =>
		fixture(async (f) => {
			f.live["task-1"] = { ...f.source, agentNativeConversationSessionIdentity: undefined };
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.transcriptReferences).toEqual([]);
			expect(preview.material.missingMaterialDescriptions.join("\n")).toContain("原生身份");
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
		}));

	it("只把与成功 ExitPlanMode 回执正文逐字一致的计划标为已批准", async () =>
		fixture(async (f) => {
			const transcript = f.source.agentNativeConversationSessionIdentity?.transcriptPath as string;
			const planPath = (await f.create().prepare(f.scope, { taskId: "task-1" })).material.planReferences[0]
				.absolutePath;
			const plan = await readFile(planPath, "utf8");
			writeFileSync(
				transcript,
				[
					JSON.stringify({
						type: "assistant",
						message: {
							content: [{ type: "tool_use", name: "ExitPlanMode", id: "approved-plan", input: { plan } }],
						},
					}),
					JSON.stringify({
						type: "user",
						message: {
							content: [
								{ type: "tool_result", tool_use_id: "approved-plan", content: "User has approved your plan." },
							],
						},
					}),
				].join("\n"),
			);
			const preview = await f.create().prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.planReferences[0]).toMatchObject({ approvalStatus: "approved" });
			writeFileSync(planPath, `${plan}新增未批准的内容`);
			expect(
				(await f.create().prepare(f.scope, { taskId: "task-1" })).material.planReferences[0].approvalStatus,
			).toBe("unconfirmed");
		}));

	it("旧会话 summary 已缺失时，保留主卡确切 Claude 声明并允许缺失材料交接", async () =>
		fixture(async (f) => {
			delete f.live["task-1"];
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) => ({ ...card, agentId: "claude" as const })),
					})),
				},
				sessions: {},
				value: null,
			}));
			const stateWithoutSource = await loadWorkspaceState(f.scope.workspacePath);
			await savePersistedWorkspaceSessionsById(f.scope.workspaceId, {}, stateWithoutSource.revision);
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.sourceTaskConversationSessionId).toBe("task-1");
			expect(preview.material.missingMaterialDescriptions.length).toBeGreaterThan(0);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
		}));

	it("切换新交接目标后在广播前先 hydrate 到 terminalManager，避免浏览器 WS ensureEntry 造出无归属空白占位", async () =>
		fixture(async (f) => {
			const observedSummariesAtBroadcast: RuntimeTaskSessionSummary[] = [];
			f.broadcastState.mockImplementation(async () => {
				const board = (await loadWorkspaceState(f.scope.workspacePath)).board;
				const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === "task-1");
				const targetId = card?.taskMainSessionHandover?.targetTaskConversationSessionId;
				if (
					targetId &&
					card?.mainTaskConversationSessionId === targetId &&
					observedSummariesAtBroadcast.length === 0
				) {
					const observed = f.manager.getSummary(targetId);
					if (observed) observedSummariesAtBroadcast.push(observed);
				}
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_agent_session", agentId: "antigravity" },
			});
			await coordinator.sweep();
			await coordinator.sweep();

			expect(observedSummariesAtBroadcast).toHaveLength(1);
			expect(observedSummariesAtBroadcast[0]?.agentId).toBe("antigravity");
			expect(observedSummariesAtBroadcast[0]?.taskConversationSessionMetadata?.workspaceTaskId).toBe("task-1");
			expect(
				observedSummariesAtBroadcast[0]?.taskConversationSessionMetadata
					?.taskAutomationSuspendedForMainSessionHandover,
			).toBe(true);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
		}));

	it("syncManager 遇到内存裸占位时会 hydrate 完整磁盘摘要（保留原生身份），而不是只贴元数据制造半残壳", async () =>
		fixture(async (f) => {
			const targetId = "task-conversation-session-forked-retry-target";
			const handoverId = "77777777-7777-4777-8777-777777777777";
			const materialDirectoryPath = join(f.scope.workspacePath, ".plan", "sync-hydrate-material");
			mkdirSync(materialDirectoryPath, { recursive: true });
			writeFileSync(join(materialDirectoryPath, "HANDOVER.md"), "# Handover\n");
			const persistedTarget = runtimeTaskSessionSummarySchema.parse({
				taskId: targetId,
				state: "idle",
				agentId: "claude",
				workspacePath: f.scope.workspacePath,
				pid: null,
				startedAt: null,
				updatedAt: 100,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: null,
				liveness: "none",
				userTurnKind: null,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "forked-native-id-preserved",
					transcriptPath: join(f.scope.workspacePath, ".plan", "forked.jsonl"),
					observedAt: 100,
				},
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "main",
					taskConversationSessionRoleAtCreation: "task_collaborator",
					taskConversationSessionHasHeldMainResponsibility: true,
					taskAutomationSuspendedForMainSessionHandover: true,
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "task-1",
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "读取交接材料并汇报现状",
				},
			});
			const barePlaceholder = runtimeTaskSessionSummarySchema.parse({
				taskId: targetId,
				state: "idle",
				agentId: null,
				workspacePath: null,
				pid: null,
				startedAt: null,
				updatedAt: 200,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: null,
				liveness: "none",
				userTurnKind: null,
			});
			const persistedBefore = await loadWorkspaceState(f.scope.workspacePath);
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) =>
							card.id !== "task-1"
								? card
								: {
										...card,
										agentId: "claude" as const,
										mainTaskConversationSessionId: targetId,
										taskMainSessionHandover: {
											handoverId,
											sourceTaskConversationSessionId: "task-1",
											targetTaskConversationSessionId: targetId,
											destination: {
												kind: "new_agent_session" as const,
												agentId: "claude" as const,
												contextInheritanceMode: "fork_complete_native_conversation" as const,
											},
											busySessionHandoverStrategy: "wait_until_ready" as const,
											status: "failed" as const,
											createdAt: 1,
											updatedAt: 200,
											userContextNotes: "",
											additionalPlanReferencePaths: [],
											materialDirectoryPath,
											errorMessage: "上次启动失败。",
											reportDeliveryStartedAt: null,
											reportDeliveryAttempt: 1,
										},
									},
						),
					})),
				},
				sessions: {
					...persistedBefore.sessions,
					[targetId]: persistedTarget,
				},
				value: null,
			}));
			f.live[targetId] = barePlaceholder;

			const coordinator = f.create();
			await coordinator.retry(f.scope, { taskId: "task-1" });
			await coordinator.sweep();

			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			const startRequest = f.startTaskSession.mock.calls[0]?.[1];
			expect(startRequest?.priorAgentConversationResumption).toEqual({
				resumptionCause: "main_session_handover_existing_target_resume",
			});
			expect(f.manager.getSummary(targetId)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
				"forked-native-id-preserved",
			);
		}));

	it("完整原生复刻（fork_complete_native_conversation）磁盘摘要受损时，自愈分支不会将其静默降级为 started_from_scratch", async () =>
		fixture(async (f) => {
			const targetId = "task-conversation-session-clobbered-fork-target";
			const handoverId = "88888888-8888-4888-8888-888888888888";
			const materialDirectoryPath = join(f.scope.workspacePath, ".plan", "clobbered-fork-material");
			mkdirSync(materialDirectoryPath, { recursive: true });
			writeFileSync(join(materialDirectoryPath, "HANDOVER.md"), "# Handover\n");
			const clobberedBarePlaceholder = runtimeTaskSessionSummarySchema.parse({
				taskId: targetId,
				state: "idle",
				agentId: null,
				workspacePath: null,
				pid: null,
				startedAt: null,
				updatedAt: 100,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: null,
				liveness: "none",
				userTurnKind: null,
			});
			const baseRecord = {
				handoverId,
				sourceTaskConversationSessionId: "task-1",
				targetTaskConversationSessionId: targetId,
				destination: {
					kind: "new_agent_session" as const,
					agentId: "claude" as const,
					contextInheritanceMode: "fork_complete_native_conversation" as const,
				},
				busySessionHandoverStrategy: "wait_until_ready" as const,
				status: "failed" as const,
				createdAt: 1,
				updatedAt: 200,
				userContextNotes: "",
				additionalPlanReferencePaths: [],
				materialDirectoryPath,
				errorMessage: "原生复刻摘要受损。",
				reportDeliveryStartedAt: null,
				reportDeliveryAttempt: 3,
			};
			const projectedSourceForFingerprint = {
				...f.source,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "task_collaborator" as const,
					taskConversationSessionRoleAtCreation: "main" as const,
					taskConversationSessionContextSource: "main" as const,
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			};
			const staleEvidenceFingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
				record: baseRecord,
				source: projectedSourceForFingerprint,
				target: clobberedBarePlaceholder,
			});
			const persistedBefore = await loadWorkspaceState(f.scope.workspacePath);
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) =>
							card.id !== "task-1"
								? card
								: {
										...card,
										agentId: "claude" as const,
										mainTaskConversationSessionId: targetId,
										taskMainSessionHandover: {
											...baseRecord,
											automaticRecovery: {
												classification: "waiting_for_machine_evidence" as const,
												stage: "preparing_target_session" as const,
												reason: "原生复刻摘要受损。",
												evidenceFingerprint: staleEvidenceFingerprint,
												attemptCount: 3,
												lastAttemptAt: Date.now() - 60_000,
												nextAttemptAt: null,
												recheckCondition: "证据变化后自动重验。",
												reportAcceptanceScanPendingContinuation: false,
												reportAcceptanceScanVisitedCursorPairs: [],
											},
										},
									},
						),
					})),
				},
				sessions: {
					...persistedBefore.sessions,
					[targetId]: clobberedBarePlaceholder,
				},
				value: null,
			}));
			f.live[targetId] = clobberedBarePlaceholder;

			f.advanceRecoveryClock(20_000);
			const coordinator = f.create();
			coordinator.start();
			await coordinator.sweep();

			const after = await loadWorkspaceState(f.scope.workspacePath);
			expect(after.sessions[targetId]?.agentId).toBeNull();
			expect(after.sessions[targetId]?.taskConversationSessionMetadata).toBeUndefined();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			await coordinator.close();

			// 手动 retry 时，即使目标摘要仍带归属元数据但缺少原生身份，也不允许静默降级为全新空白上下文启动。
			const metadataOnlyWithoutNativeIdentity = runtimeTaskSessionSummarySchema.parse({
				...clobberedBarePlaceholder,
				agentId: "claude",
				workspacePath: f.scope.workspacePath,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "main",
					taskConversationSessionRoleAtCreation: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: "task-1",
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "读取交接材料并汇报现状",
				},
			});
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: { ...state.sessions, [targetId]: metadataOnlyWithoutNativeIdentity },
				value: null,
			}));
			f.live[targetId] = metadataOnlyWithoutNativeIdentity;
			const manualRetryCoordinator = f.create();
			await manualRetryCoordinator.retry(f.scope, { taskId: "task-1" });
			await manualRetryCoordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			const afterManualRetry = await manualRetryCoordinator.getStatus(f.scope, { taskId: "task-1" });
			expect(afterManualRetry.record?.status).toBe("failed");
			expect(afterManualRetry.record?.automaticRecovery?.classification).toBe("execution_prohibited");
			expect(afterManualRetry.record?.errorMessage).toContain("未降级为全新空白上下文");
		}));

	it.each(["antigravity", "codex"] as const)(
		"历史上因安全停机持久化把未启动的新 %s 交接目标盖成空白占位且预算耗尽（3/3）时，重启 sweep 会自愈并自动恢复",
		async (targetAgentId) =>
			fixture(async (f) => {
				const targetId = `task-conversation-session-clobbered-${targetAgentId}`;
				const handoverId = "99999999-9999-4999-8999-999999999999";
				const materialDirectoryPath = join(f.scope.workspacePath, ".plan", `clobbered-handover-${targetAgentId}`);
				mkdirSync(materialDirectoryPath, { recursive: true });
				writeFileSync(join(materialDirectoryPath, "HANDOVER.md"), "# Handover\n");
				const clobberedBarePlaceholder = runtimeTaskSessionSummarySchema.parse({
					taskId: targetId,
					state: "idle",
					agentId: null,
					workspacePath: null,
					pid: null,
					startedAt: null,
					updatedAt: 100,
					lastOutputAt: null,
					reviewReason: null,
					exitCode: null,
					lastHookAt: null,
					latestHookActivity: null,
					turnOwner: null,
					liveness: "none",
					userTurnKind: null,
				});
				const baseRecord = {
					handoverId,
					sourceTaskConversationSessionId: "task-1",
					targetTaskConversationSessionId: targetId,
					destination: { kind: "new_agent_session" as const, agentId: targetAgentId },
					busySessionHandoverStrategy: "wait_until_ready" as const,
					status: "failed" as const,
					createdAt: 1,
					updatedAt: 200,
					userContextNotes: "",
					additionalPlanReferencePaths: [],
					materialDirectoryPath,
					errorMessage: "目标会话不属于当前宿主任务，未恢复。",
					reportDeliveryStartedAt: null,
					reportDeliveryAttempt: 3,
				};
				const staleEvidenceFingerprint = await fingerprintTaskMainSessionHandoverRecoveryEvidence({
					record: baseRecord,
					source: f.source,
					target: clobberedBarePlaceholder,
				});
				const persistedBefore = await loadWorkspaceState(f.scope.workspacePath);
				await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: {
						...state.board,
						columns: state.board.columns.map((column) => ({
							...column,
							cards: column.cards.map((card) =>
								card.id !== "task-1"
									? card
									: {
											...card,
											agentId: targetAgentId,
											mainTaskConversationSessionId: targetId,
											taskMainSessionHandover: {
												...baseRecord,
												automaticRecovery: {
													classification: "waiting_for_machine_evidence" as const,
													stage: "preparing_target_session" as const,
													reason: "目标会话不属于当前宿主任务，未恢复。",
													evidenceFingerprint: staleEvidenceFingerprint,
													attemptCount: 3,
													lastAttemptAt: Date.now() - 60_000,
													nextAttemptAt: null,
													recheckCondition: "证据变化后自动重验。",
													reportAcceptanceScanPendingContinuation: false,
													reportAcceptanceScanVisitedCursorPairs: [],
												},
											},
										},
							),
						})),
					},
					sessions: {
						...persistedBefore.sessions,
						[targetId]: clobberedBarePlaceholder,
					},
					value: null,
				}));
				f.live[targetId] = clobberedBarePlaceholder;

				f.advanceRecoveryClock(20_000);
				const coordinator = f.create();
				await f.startAndWaitForRecovery(coordinator);
				// 此处要验证后台定时器自行完成投递，不能手动驱动第二轮。
				await vi.waitFor(
					async () => {
						expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
							"awaiting_user_message",
						);
					},
					{ timeout: 10_000, interval: 100 },
				);

				const after = await loadWorkspaceState(f.scope.workspacePath);
				expect(after.sessions[targetId]?.agentId).toBe(targetAgentId);
				expect(after.sessions[targetId]?.taskConversationSessionMetadata?.workspaceTaskId).toBe("task-1");
				expect(f.startTaskSession).toHaveBeenCalledTimes(1);
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			}),
	);

	it("recoverWithNewAgentSession 在广播前即把新接任会话水合进 terminalManager", async () =>
		fixture(async (f) => {
			const previousTargetId = "task-conversation-session-failed-prev-target";
			const handoverId = "66666666-6666-4666-8666-666666666666";
			const materialDirectoryPath = join(f.scope.workspacePath, ".plan", "recover-hydrate-material");
			mkdirSync(materialDirectoryPath, { recursive: true });
			writeFileSync(join(materialDirectoryPath, "HANDOVER.md"), "# Handover\n");
			const previousTarget = runtimeTaskSessionSummarySchema.parse({
				taskId: previousTargetId,
				state: "idle",
				agentId: "antigravity",
				workspacePath: f.scope.workspacePath,
				pid: null,
				startedAt: 10,
				updatedAt: 200,
				lastOutputAt: 200,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: null,
				liveness: "none",
				userTurnKind: null,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "main",
					taskConversationSessionRoleAtCreation: "task_collaborator",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "读取交接材料并汇报现状",
				},
			});
			const persistedBefore = await loadWorkspaceState(f.scope.workspacePath);
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) =>
							card.id !== "task-1"
								? card
								: {
										...card,
										agentId: "antigravity" as const,
										mainTaskConversationSessionId: previousTargetId,
										taskMainSessionHandover: {
											handoverId,
											sourceTaskConversationSessionId: "task-1",
											targetTaskConversationSessionId: previousTargetId,
											destination: { kind: "new_agent_session" as const, agentId: "antigravity" as const },
											busySessionHandoverStrategy: "wait_until_ready" as const,
											status: "failed" as const,
											createdAt: 1,
											updatedAt: 200,
											userContextNotes: "",
											additionalPlanReferencePaths: [],
											materialDirectoryPath,
											errorMessage: "需要新建接任会话。",
											reportDeliveryStartedAt: 150,
											reportDeliveryAttempt: 1,
										},
									},
						),
					})),
				},
				sessions: {
					...persistedBefore.sessions,
					[previousTargetId]: previousTarget,
				},
				value: null,
			}));
			f.live[previousTargetId] = previousTarget;

			const observedReplacementAtBroadcast: RuntimeTaskSessionSummary[] = [];
			f.broadcastState.mockImplementation(async () => {
				const board = (await loadWorkspaceState(f.scope.workspacePath)).board;
				const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === "task-1");
				const targetId = card?.taskMainSessionHandover?.targetTaskConversationSessionId;
				if (targetId && targetId !== previousTargetId && observedReplacementAtBroadcast.length === 0) {
					const observed = f.manager.getSummary(targetId);
					if (observed) observedReplacementAtBroadcast.push(observed);
				}
			});

			const coordinator = f.create();
			await coordinator.recoverWithNewAgentSession(f.scope, {
				taskId: "task-1",
				expectedHandoverId: handoverId,
				expectedReportDeliveryAttempt: 1,
				requestId: "55555555-5555-4555-8555-555555555555",
				acknowledgePossibleDuplicateReport: true,
			});

			expect(observedReplacementAtBroadcast).toHaveLength(1);
			expect(observedReplacementAtBroadcast[0]?.agentId).toBe("antigravity");
			expect(observedReplacementAtBroadcast[0]?.taskConversationSessionMetadata?.workspaceTaskId).toBe("task-1");
		}));

	it("已有会话 clean 交接直接切主并立即完成，不生成材料、不发提示词、不拉起进程，且支持再次切回", async () =>
		fixture(async (f) => {
			const planPath = join(f.scope.workspacePath, ".plan", "approved-capability.md");
			const peer = installExistingPeer(f, "codex");
			// 模拟已退出/被回收的目标会话：非 live，验证 clean 交接不主动拉起进程。
			f.live[peer.taskId] = mergeSummaryWithFacets(
				{ ...peer, pid: null, startedAt: 500 },
				{ turnOwner: "user", liveness: "exited", userTurnKind: "review" },
			);
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: {
					kind: "existing_agent_session",
					agentId: "codex",
					taskConversationSessionId: peer.taskId,
				},
				handoverPromptMode: "clean_switch_without_prompt",
				userContextNotes: "应被 clean 模式忽略的补充说明",
				additionalPlanReferencePaths: [planPath],
			});
			await coordinator.sweep();

			const status = await coordinator.getStatus(f.scope, { taskId: "task-1" });
			expect(status.record?.status).toBe("completed");
			expect(status.record?.handoverPromptMode).toBe("clean_switch_without_prompt");
			expect(status.record?.materialDirectoryPath).toBeNull();
			expect(status.record?.targetSessionStartupCompletedAt).toBe(500);
			expect(status.record?.userContextNotes).toBe("");
			expect(status.record?.additionalPlanReferencePaths).toEqual([]);
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			const workspaceContext = await loadWorkspaceContext(f.scope.workspacePath);
			const ledger = await readTaskMessageInjectionLedger(
				getTaskMessageInjectionLedgerPath(workspaceContext.statePath),
			);
			expect(ledger).toEqual([]);
			expect(
				existsSync(
					join(
						process.env.HOME ?? "",
						".cline",
						"kanban",
						"cross-task-handoff-artifacts",
						f.scope.workspaceId,
						"task-task-1-main-session-handover",
						request.requestId,
					),
				),
			).toBe(false);

			const persisted = await loadWorkspaceState(f.scope.workspacePath);
			const card = findFixtureTaskCard(persisted.board);
			expect(card.mainTaskConversationSessionId).toBe(peer.taskId);
			expect(card.agentId).toBe("codex");
			expect(
				resolveTaskMainSessionHandoverForDurableTargetResume(card, peer.taskId)?.targetSessionStartupCompletedAt,
			).toBe(500);
			const oldMain = persisted.sessions["task-1"];
			expect(oldMain?.taskConversationSessionMetadata?.taskConversationSessionHasHeldMainResponsibility).toBe(true);
			expect(oldMain?.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings).toBeDefined();
			expect(
				f.manager.getSummary(peer.taskId)?.taskConversationSessionMetadata
					?.taskAutomationSuspendedForMainSessionHandover,
			).toBe(false);

			// 可以再次无提示词切回原主会话。
			await coordinator.request(f.scope, {
				...request,
				expectedMainTaskConversationSessionId: peer.taskId,
				requestId: "66666666-6666-4666-8666-666666666666",
				destination: {
					kind: "existing_agent_session",
					agentId: "claude",
					taskConversationSessionId: "task-1",
				},
				handoverPromptMode: "clean_switch_without_prompt",
			});
			await coordinator.sweep();
			const afterReturn = await loadWorkspaceState(f.scope.workspacePath);
			const cardAfterReturn = findFixtureTaskCard(afterReturn.board);
			expect(cardAfterReturn.mainTaskConversationSessionId).toBe("task-1");
			expect(cardAfterReturn.agentId).toBe("claude");
			expect(cardAfterReturn.taskMainSessionHandover?.status).toBe("completed");
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("已有会话 clean 交接在阻塞时保留等待与强制中断策略，空闲后无提示词完成切主", async () =>
		fixture(async (f) => {
			const peer = installExistingPeer(f, "codex");
			f.live["task-1"] = mergeSummaryWithFacets(
				{ ...f.source, pid: 101, runtimeSessionIncarnationId: "source-inc" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add("task-1");
			const coordinator = f.create();

			// 1. 等待策略：阻塞期间不切主，变为空闲后立即完成 clean 切主。
			await coordinator.request(f.scope, {
				...request,
				destination: {
					kind: "existing_agent_session",
					agentId: "codex",
					taskConversationSessionId: peer.taskId,
				},
				handoverPromptMode: "clean_switch_without_prompt",
				busySessionHandoverStrategy: "wait_until_ready",
			});
			await coordinator.sweep();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"waiting_for_sessions_to_stop",
			);
			expect(
				findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board).mainTaskConversationSessionId,
			).toBeUndefined();

			f.live["task-1"] = mergeSummaryWithFacets(f.live["task-1"], {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			});
			await coordinator.sweep();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();

			// 2. 强制中断策略：中断当前主会话后，clean 切回 task-1。
			f.live[peer.taskId] = mergeSummaryWithFacets(
				{ ...peer, pid: 202, runtimeSessionIncarnationId: "peer-inc" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add(peer.taskId);
			const forceStop = vi.fn(async (id: string) => {
				f.liveProcessSessionIds.delete(id);
				f.live[id] = mergeSummaryWithFacets(
					{ ...f.live[id], pid: null },
					{ turnOwner: "user", liveness: "exited", userTurnKind: "interrupted" },
				);
			});
			f.manager.forceStopTaskSession = forceStop;
			await coordinator.request(f.scope, {
				...request,
				expectedMainTaskConversationSessionId: peer.taskId,
				requestId: "77777777-7777-4777-8777-777777777777",
				destination: {
					kind: "existing_agent_session",
					agentId: "claude",
					taskConversationSessionId: "task-1",
				},
				handoverPromptMode: "clean_switch_without_prompt",
				busySessionHandoverStrategy: "interrupt_blocking_sessions",
			});
			await coordinator.sweep();
			expect(forceStop).toHaveBeenCalledWith(peer.taskId);
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
			expect(
				findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board).mainTaskConversationSessionId,
			).toBe("task-1");
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("新建会话目标拒绝无提示词交接，普通交接拒绝空白自定义提示词", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			await expect(
				coordinator.request(f.scope, {
					...request,
					destination: { kind: "new_agent_session", agentId: "codex" },
					handoverPromptMode: "clean_switch_without_prompt",
				}),
			).rejects.toThrow("仅交接给已有会话时允许无提示词直接切换主会话。");

			await expect(
				coordinator.request(f.scope, {
					...request,
					destination: { kind: "new_agent_session", agentId: "codex" },
					customReportPromptBody: "   \n\t ",
				}),
			).rejects.toThrow("交接提示词正文不能为空。");
		}));

	it("普通交接支持裁剪材料段与单条计划、编辑提示词与关闭 Codex /plan 前缀，不落盘被排除快照", async () =>
		fixture(async (f) => {
			const planPath = join(f.scope.workspacePath, ".plan", "approved-capability.md");
			const secondPlanPath = join(f.scope.workspacePath, ".plan", "excluded-draft.md");
			writeFileSync(secondPlanPath, "不应被包含的草案计划\n");
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_agent_session", agentId: "codex" },
				additionalPlanReferencePaths: [secondPlanPath],
				materialSelection: {
					includeTaskPrompt: false,
					includeCurrentWorkPhaseGoal: false,
					includePlanReferences: true,
					excludedPlanReferencePaths: [secondPlanPath],
					includeEmbeddedPlanReferences: false,
					includeTranscriptReferences: false,
					includeLastAgentMessage: false,
					includeWorkspaceGitState: false,
					includeUserIntentContext: false,
					includeMissingMaterialDescriptions: false,
				},
				customReportPromptBody: "仅按 {{HANDOVER_MD_PATH}} 核对保留的计划文件。",
				includeCodexPlanPrefix: false,
			});
			await coordinator.sweep();

			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(record?.materialDirectoryPath);
			const markdown = await readFile(join(record.materialDirectoryPath, "HANDOVER.md"), "utf8");
			const persistedJson = JSON.parse(
				await readFile(join(record.materialDirectoryPath, "handover-material.json"), "utf8"),
			) as Record<string, unknown>;

			expect(markdown).not.toContain("## 原任务需求与用户约束");
			expect(markdown).not.toContain("## 当前阶段目标");
			expect(markdown).not.toContain("## 意图材料来源");
			expect(markdown).not.toContain("## 最后一条可确认的 agent 正文");
			expect(markdown).not.toContain("## 工作区当前状态");
			expect(markdown).not.toContain("## 材料缺失与证据限制");
			expect(markdown).not.toContain("## 接任要求");
			expect(markdown).toContain(planPath);
			expect(markdown).not.toContain(secondPlanPath);
			expect(markdown).not.toContain("transcript 快照");

			expect(existsSync(join(record.materialDirectoryPath, "source-plan-reference-1.md"))).toBe(true);
			expect(existsSync(join(record.materialDirectoryPath, "source-plan-reference-2.md"))).toBe(false);
			expect(existsSync(join(record.materialDirectoryPath, "source-agent-transcript-1.jsonl"))).toBe(false);

			expect(persistedJson.sourceNativeConversationSessionId).toBe(
				f.source.agentNativeConversationSessionIdentity?.nativeSessionId,
			);
			expect(persistedJson.workspacePath).toBe(f.scope.workspacePath);
			expect(persistedJson.taskPrompt).toBe("");
			expect(persistedJson.lastAgentMessage).toBeNull();
			expect(persistedJson.transcriptReferences).toEqual([]);
			expect(persistedJson.userIntentContext).toBeUndefined();

			const sentPrompt = f.sendTaskChatMessage.mock.calls[0]?.[1]?.text;
			expect(sentPrompt).toBe(
				`KANBAN_MAIN_SESSION_HANDOVER_REPORT:${record.handoverId}:report:0\n仅按 ${join(record.materialDirectoryPath, "HANDOVER.md")} 核对保留的计划文件。`,
			);
			expect(sentPrompt).not.toMatch(/^\/plan /u);
		}));

	it("普通交接新建非 Codex 支持关闭 Plan Mode，且 retry 与 recoverWithNewAgentSession 保留自定义配置", async () =>
		fixture(async (f) => {
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟首次启动失败" });
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_agent_session", agentId: "claude" },
				materialSelection: {
					includeTaskPrompt: true,
					includeCurrentWorkPhaseGoal: true,
					includePlanReferences: true,
					includeEmbeddedPlanReferences: true,
					includeTranscriptReferences: false,
					includeLastAgentMessage: true,
					includeWorkspaceGitState: true,
					includeUserIntentContext: true,
					includeMissingMaterialDescriptions: true,
				},
				customReportPromptBody: "读取 {{HANDOVER_MD_PATH}} 后直接开始核对。",
				startNewTargetInPlanMode: false,
			});
			await coordinator.sweep();
			expect(f.startTaskSession.mock.calls[0]?.[1]?.startInPlanMode).toBe(false);

			await coordinator.retry(f.scope, { taskId: "task-1" });
			await coordinator.sweep();
			const afterRetry = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(afterRetry);
			expect(afterRetry.startNewTargetInPlanMode).toBe(false);
			expect(afterRetry.customReportPromptBody).toBe("读取 {{HANDOVER_MD_PATH}} 后直接开始核对。");
			expect(afterRetry.materialSelection?.includeTranscriptReferences).toBe(false);
			expect(f.startTaskSession.mock.calls[1]?.[1]?.startInPlanMode).toBe(false);
			expect(f.sendTaskChatMessage.mock.calls[0]?.[1]?.text).toContain("读取 ");
			expect(f.sendTaskChatMessage.mock.calls[0]?.[1]?.text).toContain("HANDOVER.md 后直接开始核对。");

			// 模拟失败后经 recoverWithNewAgentSession 另建会话，确认仍保留自定义配置。
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) => ({
						...column,
						cards: column.cards.map((card) =>
							card.id !== "task-1" || !card.taskMainSessionHandover
								? card
								: {
										...card,
										taskMainSessionHandover: {
											...card.taskMainSessionHandover,
											status: "failed" as const,
											errorMessage: "模拟不确定投递",
										},
									},
						),
					})),
				},
				value: null,
			}));
			await coordinator.recoverWithNewAgentSession(f.scope, {
				taskId: "task-1",
				expectedHandoverId: afterRetry.handoverId,
				expectedReportDeliveryAttempt: afterRetry.reportDeliveryAttempt,
				requestId: "88888888-8888-4888-8888-888888888888",
				acknowledgePossibleDuplicateReport: true,
			});
			await coordinator.sweep();
			const afterRecover = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(afterRecover?.startNewTargetInPlanMode).toBe(false);
			expect(afterRecover?.customReportPromptBody).toBe("读取 {{HANDOVER_MD_PATH}} 后直接开始核对。");
			expect(afterRecover?.materialSelection?.includeTranscriptReferences).toBe(false);
			expect(f.startTaskSession.mock.calls[2]?.[1]?.startInPlanMode).toBe(false);
		}));

	it("原生复刻即使取消包含 transcript 引用，仍能基于来源原生 transcript 完成复刻", async () =>
		fixture(async (f) => {
			f.prepareTranscriptNativeFork.mockImplementationOnce(
				async (input: Parameters<typeof prepareTaskMainSessionHandoverTranscriptNativeFork>[0]) => {
					expect(input.sourceTranscriptSnapshotPath).toBeUndefined();
					expect(input.sourceTranscriptPath).toBe(f.source.agentNativeConversationSessionIdentity?.transcriptPath);
					return {
						nativeSessionId: "forked-claude-session-id",
						transcriptPath: input.sourceTranscriptPath,
						sourceCompletedTurnCount: null,
						codexConversationStorageHomeDirectoryPath: undefined,
					};
				},
			);
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: {
					kind: "new_agent_session",
					agentId: "claude",
					contextInheritanceMode: "fork_complete_native_conversation",
				},
				materialSelection: {
					includeTaskPrompt: true,
					includeCurrentWorkPhaseGoal: true,
					includePlanReferences: true,
					includeEmbeddedPlanReferences: true,
					includeTranscriptReferences: false,
					includeLastAgentMessage: true,
					includeWorkspaceGitState: true,
					includeUserIntentContext: true,
					includeMissingMaterialDescriptions: true,
				},
			});
			await coordinator.sweep();
			expect(f.prepareTranscriptNativeFork).toHaveBeenCalledTimes(1);
			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(record?.materialDirectoryPath);
			expect(existsSync(join(record.materialDirectoryPath, "source-agent-transcript-1.jsonl"))).toBe(false);
			// 原生复刻的内部冻结凭据与快照放在独立内部目录，避免 transcript 副本落入 HANDOVER.md 所在目录。
			expect(record.nativeForkPreparationReceiptPath).toContain("main-session-handover-native-fork");
			expect(record.nativeForkPreparationReceiptPath).not.toContain(record.materialDirectoryPath);
			expect(f.prepareTranscriptNativeFork.mock.calls[0]?.[0].startInPlanMode).toBe(true);
		}));

	it("仅排除 Git 状态与 Transcript 引用时保留缺失提示不注入伪造报错、脱敏最后消息路径，且规范化提示词末尾换行", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: { kind: "new_agent_session", agentId: "codex" },
				materialSelection: {
					includeTaskPrompt: true,
					includeCurrentWorkPhaseGoal: true,
					includePlanReferences: false,
					includeEmbeddedPlanReferences: false,
					includeTranscriptReferences: false,
					includeLastAgentMessage: true,
					includeWorkspaceGitState: false,
					includeUserIntentContext: true,
					includeMissingMaterialDescriptions: true,
				},
				customReportPromptBody: "请读取 {{HANDOVER_MD_PATH}} 后继续。\r\n\n  ",
				includeCodexPlanPrefix: true,
			});
			await coordinator.sweep();

			const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(record?.materialDirectoryPath);
			const markdown = await readFile(join(record.materialDirectoryPath, "HANDOVER.md"), "utf8");
			const persistedJson = JSON.parse(
				await readFile(join(record.materialDirectoryPath, "handover-material.json"), "utf8"),
			) as {
				lastAgentMessage?: { text: string; sourceReference: string } | null;
				missingMaterialDescriptions?: string[];
			};

			expect(markdown).not.toContain("## 计划与 transcript 引用");
			expect(markdown).not.toContain("无法读取任务工作目录的 git 状态");
			expect(markdown).not.toContain("无法确认任务工作目录的 HEAD");
			expect(markdown).not.toContain("claude-task-history.jsonl");
			expect(persistedJson.lastAgentMessage?.text).toContain("已完成第一部分");
			expect(persistedJson.lastAgentMessage?.sourceReference).not.toContain("claude-task-history.jsonl");
			expect(
				(persistedJson.missingMaterialDescriptions ?? []).some(
					(entry) => entry.includes("git 状态") || entry.includes("HEAD"),
				),
			).toBe(false);

			const sentPrompt = f.sendTaskChatMessage.mock.calls[0]?.[1]?.text;
			expect(sentPrompt).toBe(renderTaskMainSessionHandoverReportPrompt(record));
			expect(sentPrompt).toBe(sentPrompt?.trim());
			expect(sentPrompt).not.toContain("\r");
			const workspaceContext = await loadWorkspaceContext(f.scope.workspacePath);
			const ledger = await readTaskMessageInjectionLedger(
				getTaskMessageInjectionLedgerPath(workspaceContext.statePath),
			);
			expect(ledger[0]?.prompt_sha256).toBe(
				createHash("sha256")
					.update(sentPrompt ?? "")
					.digest("hex"),
			);
		}));

	it("OMP 原生复刻关闭 Plan Mode 时透传 startInPlanMode=false（含恢复复刻）", async () =>
		fixture(async (f) => {
			assert(f.source.agentNativeConversationSessionIdentity);
			f.live["task-1"] = {
				...f.source,
				agentId: "omp",
				agentNativeConversationSessionIdentity: {
					...f.source.agentNativeConversationSessionIdentity,
					sourceAgentId: "omp",
				},
			};
			const coordinator = f.create();
			await coordinator.request(f.scope, {
				...request,
				destination: {
					kind: "new_agent_session",
					agentId: "omp",
					contextInheritanceMode: "fork_complete_native_conversation",
				},
				startNewTargetInPlanMode: false,
			});
			await coordinator.sweep();
			expect(f.prepareTranscriptNativeFork).toHaveBeenCalledTimes(1);
			expect(f.prepareTranscriptNativeFork.mock.calls[0]?.[0].startInPlanMode).toBe(false);
		}));

	it("支持可选 modelId 透传至目标启动设置与 HANDOVER.md，缺省不覆盖，非法 modelId 报 BAD_REQUEST", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			const prepared = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(prepared.targetAgentCapabilities?.find((c) => c.agentId === "codex")?.supportsModelOverride).toBe(true);
			expect(prepared.targetAgentCapabilities?.find((c) => c.agentId === "antigravity")?.supportsModelOverride).toBe(
				false,
			);

			await expect(
				coordinator.request(f.scope, {
					...request,
					requestId: "aaaa1111-1111-4111-8111-111111111111",
					destination: { kind: "new_agent_session", agentId: "antigravity" },
					modelId: "gemini-4-neon-high",
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });

			await expect(
				coordinator.request(f.scope, {
					...request,
					requestId: "aaaa2222-2222-4222-8222-222222222222",
					expectedMainTaskConversationSessionId: "wrong-main-session-id",
					destination: { kind: "new_agent_session", agentId: "codex" },
					modelId: "gpt-6.3-astra",
				}),
			).rejects.toMatchObject({ code: "CONFLICT" });

			await coordinator.request(
				f.scope,
				{
					...request,
					requestId: "aaaa3333-3333-4333-8333-333333333333",
					destination: { kind: "new_agent_session", agentId: "codex" },
					modelId: "gpt-6.3-astra",
					startNewTargetInPlanMode: true,
					includeCodexPlanPrefix: true,
				},
				{
					decodedCliActorClaimsRequestHeader: {
						cliActorClaimsRequestHeaderStatus: "present",
						claims: {
							invokingKanbanCliCodeVersion: "1.0.0",
							invokingProcessWorkingDirectory: f.scope.workspacePath,
							claimedEnvironmentVariableValuesByName: {
								KANBAN_HOOK_WORKSPACE_ID: f.scope.workspaceId,
								KANBAN_TASK_ID: "task-orchestrator",
								KANBAN_TASK_CONVERSATION_SESSION_ID: "task-orchestrator",
							},
						},
					},
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
				},
			);
			await coordinator.sweep();

			const status = await coordinator.getStatus(f.scope, { taskId: "task-1" });
			expect(status.record?.modelId).toBe("gpt-6.3-astra");
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession.mock.calls[0]?.[1]).toMatchObject({
				agentId: "codex",
				terminalAgentModelOverrideSettings: {
					agentId: "codex",
					modelId: "gpt-6.3-astra",
				},
			});
			// 卡片同步写入新主会话模型覆盖，确保后续 Restart / 闲置回收自动续跑 / task resume 不会丢掉 --model。
			const switchedCard = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
				.flatMap((column) => column.cards)
				.find((card) => card.id === "task-1");
			expect(switchedCard?.terminalAgentModelOverrideSettings).toEqual({
				agentId: "codex",
				modelId: "gpt-6.3-astra",
			});
			assert(status.record?.materialDirectoryPath);
			const markdown = await readFile(join(status.record.materialDirectoryPath, "HANDOVER.md"), "utf8");
			expect(markdown).toContain("codex / gpt-6.3-astra");

			// 模拟首次交接进入 completed 后，再次交接且不指定 modelId 时，清除卡片上旧主会话遗留的模型覆盖（缺省不覆盖）。
			const currentMainSessionId = switchedCard?.mainTaskConversationSessionId ?? "task-1";
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) => ({
						...col,
						cards: col.cards.map((card) =>
							card.id === "task-1" && card.taskMainSessionHandover
								? {
										...card,
										taskMainSessionHandover: {
											...card.taskMainSessionHandover,
											status: "completed" as const,
										},
									}
								: card,
						),
					})),
				},
				value: null,
			}));
			f.live[currentMainSessionId] = mergeSummaryWithFacets(f.live[currentMainSessionId] ?? f.source, {
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
			});
			await coordinator.request(f.scope, {
				...request,
				requestId: "aaaa3334-3334-4334-8334-333433343334",
				expectedMainTaskConversationSessionId: currentMainSessionId,
				destination: { kind: "new_agent_session", agentId: "claude" },
			});
			await coordinator.sweep();
			const afterDefaultHandoverCard = (await loadWorkspaceState(f.scope.workspacePath)).board.columns
				.flatMap((column) => column.cards)
				.find((card) => card.id === "task-1");
			expect(afterDefaultHandoverCard?.terminalAgentModelOverrideSettings).toBeUndefined();
			expect(f.startTaskSession.mock.calls[1]?.[1]?.terminalAgentModelOverrideSettings).toBeUndefined();
		}));

	it("cancel 与 retry 校验 expectedHandoverId，retry 护栏拒绝 interrupt_blocking_sessions 且对 wait_until_ready 允许重试", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			const cliEvidence = {
				decodedCliActorClaimsRequestHeader: {
					cliActorClaimsRequestHeaderStatus: "present" as const,
					claims: {
						invokingKanbanCliCodeVersion: "1.0.0",
						invokingProcessWorkingDirectory: f.scope.workspacePath,
						claimedEnvironmentVariableValuesByName: {
							KANBAN_HOOK_WORKSPACE_ID: f.scope.workspaceId,
							KANBAN_TASK_ID: "task-orchestrator",
							KANBAN_TASK_CONVERSATION_SESSION_ID: "task-orchestrator",
						},
					},
				},
				webUiPageLoadRequestOriginNonceVerificationStatus: "absent" as const,
			};
			const handoverId1 = "aaaa4444-4444-4444-8444-444444444444";
			await coordinator.request(
				f.scope,
				{
					...request,
					requestId: handoverId1,
					destination: { kind: "new_agent_session", agentId: "codex" },
					modelId: "gpt-6.3-astra",
				},
				cliEvidence,
			);
			// 错误的 expectedHandoverId 必须 fail-closed 报 CONFLICT
			await expect(
				coordinator.cancel(f.scope, { taskId: "task-1", expectedHandoverId: "wrong-handover-id" }, cliEvidence),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const cancelled = await coordinator.cancel(
				f.scope,
				{ taskId: "task-1", expectedHandoverId: handoverId1 },
				cliEvidence,
			);
			expect(cancelled.record?.status).toBe("cancelled");

			// 模拟 Web 发起的 interrupt_blocking_sessions 失败记录：CLI 护栏 forbidInterruptBlockingSessions=true 必须拒绝 retry
			const handoverId2 = "aaaa5555-5555-4555-8555-555555555555";
			await coordinator.request(f.scope, {
				...request,
				requestId: handoverId2,
				destination: { kind: "new_agent_session", agentId: "codex" },
				busySessionHandoverStrategy: "interrupt_blocking_sessions",
			});
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) => ({
						...col,
						cards: col.cards.map((card) =>
							card.id === "task-1" && card.taskMainSessionHandover
								? {
										...card,
										taskMainSessionHandover: {
											...card.taskMainSessionHandover,
											status: "failed" as const,
											errorMessage: "中断超时",
										},
									}
								: card,
						),
					})),
				},
				value: null,
			}));
			await expect(
				coordinator.retry(
					f.scope,
					{ taskId: "task-1", expectedHandoverId: "wrong-handover-id", forbidInterruptBlockingSessions: true },
					cliEvidence,
				),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				coordinator.retry(
					f.scope,
					{ taskId: "task-1", expectedHandoverId: handoverId2, forbidInterruptBlockingSessions: true },
					cliEvidence,
				),
			).rejects.toMatchObject({ code: "CONFLICT" });

			// 取消该强制中断记录后发起 wait_until_ready 交接，失败后可通过 CLI retry（带 expectedHandoverId + forbidInterruptBlockingSessions）恢复
			await coordinator.cancel(f.scope, { taskId: "task-1", expectedHandoverId: handoverId2 }, cliEvidence);
			const handoverId3 = "aaaa6666-6666-4666-8666-666666666666";
			await coordinator.request(
				f.scope,
				{
					...request,
					requestId: handoverId3,
					destination: { kind: "new_agent_session", agentId: "codex" },
					modelId: "gpt-6.3-astra",
					busySessionHandoverStrategy: "wait_until_ready",
				},
				cliEvidence,
			);
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) => ({
						...col,
						cards: col.cards.map((card) =>
							card.id === "task-1" && card.taskMainSessionHandover
								? {
										...card,
										taskMainSessionHandover: {
											...card.taskMainSessionHandover,
											status: "failed" as const,
											errorMessage: "临时错误",
										},
									}
								: card,
						),
					})),
				},
				value: null,
			}));
			const retried = await coordinator.retry(
				f.scope,
				{ taskId: "task-1", expectedHandoverId: handoverId3, forbidInterruptBlockingSessions: true },
				cliEvidence,
			);
			expect(retried.record?.status).toBe("waiting_for_sessions_to_stop");
			expect(retried.record?.reportDeliveryAttempt).toBe(1);
		}));
});
