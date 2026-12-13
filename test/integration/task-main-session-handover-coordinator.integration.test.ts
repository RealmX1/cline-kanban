import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpTaskSessionService } from "../../src/acp-client-session/acp-task-session-service";
import {
	readBacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import { loadRuntimeConfig } from "../../src/config/runtime-config";
import {
	type RuntimeBoardData,
	type RuntimeTaskChatSendRequest,
	type RuntimeTaskChatSendResponse,
	type RuntimeTaskSessionStartRequest,
	type RuntimeTaskSessionStartResponse,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../src/core/api-contract";
import {
	isAgentAwaitingModalUserDecision,
	mergeSummaryWithFacets,
	resolveSessionFacets,
} from "../../src/core/session-activity";
import { moveTaskToColumn } from "../../src/core/task-board-mutations";
import { taskClosureRecordSchema } from "../../src/core/task-closure-contract";
import { taskMainSessionHandoverRequestSchema } from "../../src/core/task-main-session-handover-contract";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../../src/core/task-message-injection-ledger";
import { setTaskCardShelvingState } from "../../src/core/task-shelving-state";
import type {
	prepareCodexMainSessionHandoverNativeFork,
	prepareCodexMainSessionHandoverRecoveryNativeFork,
} from "../../src/server/codex-main-session-handover-native-fork";
import { fingerprintTaskMainSessionHandoverRecoveryEvidence } from "../../src/server/task-main-session-handover-automatic-recovery";
import {
	createTaskMainSessionHandoverCoordinator,
	renderTaskMainSessionHandoverReportPrompt,
} from "../../src/server/task-main-session-handover-coordinator";
import type { prepareTaskMainSessionHandoverTranscriptNativeFork } from "../../src/server/task-main-session-handover-native-fork";
import type { queryCodexMainSessionHandoverReportAcceptance } from "../../src/server/task-main-session-handover-report-acceptance";
import {
	MAIN_SESSION_HANDOVER_ORIGINAL_BACKLOG_LAUNCH_UNCONFIRMED,
	resolveTaskMainSessionHandoverForDurableTargetResume,
	type TaskMainSessionHandoverStartContext,
} from "../../src/server/task-main-session-handover-start-eligibility";
import { captureTaskMainSessionHandoverReportNativeIdentity } from "../../src/state/capture-task-main-session-handover-report-native-identity";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../../src/state/complete-task-main-session-handover-after-user-message";
import { confirmTaskMainSessionHandoverInputAfterCorrelatedProcessingHooks } from "../../src/state/confirm-task-main-session-handover-input-after-correlated-processing-hooks";
import { persistCodexNativeDirectInputReadinessReconciliation } from "../../src/state/persist-codex-native-direct-input-readiness-reconciliation";
import type { RecoverableHookReviewLifecycleEventDeliveries } from "../../src/state/recoverable-hook-review-lifecycle-event-deliveries";
import {
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
	savePersistedWorkspaceSessionsById,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { writeTaskClosureOperation } from "../../src/task-closure/task-closure-operation-store";
import { createTaskConversationSessionOperationStore } from "../../src/task-conversation-sessions/task-conversation-session-operation-store";
import * as commandDiscovery from "../../src/terminal/command-discovery";
import type { TerminalSessionManager } from "../../src/terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../../src/trpc/app-router";
import { createRuntimeApi } from "../../src/trpc/runtime-api";
import { createTaskCardActionPerTaskCommandSerializer } from "../../src/trpc/task-card-action-per-task-command-serializer";
import { createWorkspaceApi } from "../../src/trpc/workspace-api";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";

describe.sequential("主会话交接的持久控制与会话身份", () => {
	async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
		const root = createIsolatedGitTestWorkspaceFixture();
		const previousHome = process.env.HOME;
		const previousProfile = process.env.USERPROFILE;
		process.env.HOME = root.isolatedHomeDirectoryPath;
		process.env.USERPROFILE = root.isolatedHomeDirectoryPath;
		let context: Awaited<ReturnType<typeof setup>> | undefined;
		try {
			context = await setup(root);
			await run(context);
		} finally {
			if (context) for (const coordinator of context.coordinators) await coordinator.close();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousProfile;
			root.cleanup();
		}
	}
	async function setup(root: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>) {
		const repositoryPath = join(root.ownedIntegrationProjectsDirectoryPath, "handover-project");
		mkdirSync(repositoryPath, { recursive: true });
		const repository = root.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" });
		writeFileSync(join(repositoryPath, "implementation.txt"), "已经实现的内容\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "交接基线",
			authorAndCommitterIsoDate: "2026-10-18T00:00:00Z",
		});
		const planDirectory = join(repositoryPath, ".plan");
		mkdirSync(planDirectory, { recursive: true });
		const planPath = join(planDirectory, "approved-capability.md");
		writeFileSync(planPath, "计划：实现能力并验证\n");
		const transcriptPath = join(root.isolatedHomeDirectoryPath, "claude-task-history.jsonl");
		writeFileSync(
			transcriptPath,
			[
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "text", text: `已完成第一部分，计划位于 ${planPath}` }] },
				}),
				"",
			].join("\n"),
		);
		const source = runtimeTaskSessionSummarySchema.parse({
			taskId: "task-1",
			state: "awaiting_review",
			agentId: "claude",
			workspacePath: repositoryPath,
			pid: null,
			startedAt: 1,
			updatedAt: 1,
			lastOutputAt: 1,
			reviewReason: "hook",
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId: "11111111-1111-4111-8111-111111111111",
				transcriptPath,
				observedAt: 1,
			},
		});
		const live: Record<string, RuntimeTaskSessionSummary> = { "task-1": source };
		const board: RuntimeBoardData = {
			columns: [
				{
					id: "in_progress",
					title: "In Progress",
					cards: [
						{
							id: "task-1",
							title: "旧 Claude 任务",
							prompt: `完成计划 ${planPath}`,
							baseRef: "main",
							startInPlanMode: false,
							taskAgentPermissionMode: "bypass_all_permission_prompts",
							autoReviewEnabled: true,
							worktreeMode: "inplace",
							createdAt: 1,
							updatedAt: 1,
						},
					],
				},
			],
		};
		await loadWorkspaceContext(repositoryPath);
		await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, { board, sessions: live });
		const scope = {
			workspaceId: (await loadWorkspaceContext(repositoryPath)).workspaceId,
			workspacePath: repositoryPath,
		};
		const liveProcessSessionIds = new Set<string>();
		const manager = {
			hasLiveTaskSession: vi.fn((id: string) => liveProcessSessionIds.has(id)),
			hydrateFromRecord: (summaries: Record<string, RuntimeTaskSessionSummary>) => Object.assign(live, summaries),
			listSummaries: () => Object.values(live),
			getSummary: (id: string) => live[id] ?? null,
			applyTaskConversationSessionMetadata: (
				id: string,
				metadata: RuntimeTaskSessionSummary["taskConversationSessionMetadata"],
			) => {
				if (live[id]) live[id] = { ...live[id], taskConversationSessionMetadata: metadata };
				return live[id] ?? null;
			},
			stopTaskSession: vi.fn((id: string) => live[id] ?? null),
		} as unknown as TerminalSessionManager;
		const startTaskSession = vi.fn(
			async (
				_scope: RuntimeTrpcWorkspaceScope,
				input: RuntimeTaskSessionStartRequest,
				_context?: TaskMainSessionHandoverStartContext,
			): Promise<RuntimeTaskSessionStartResponse> => {
				const reserved = (await loadWorkspaceState(repositoryPath)).sessions[input.taskId];
				const summary = runtimeTaskSessionSummarySchema.parse({
					...source,
					taskId: input.taskId,
					agentId: input.agentId ?? "codex",
					sessionTransport: input.requestedAgentSessionTransport ?? "pty_terminal",
					taskConversationMode: input.taskConversationMode,
					taskConversationSessionMetadata: input.taskConversationSessionMetadata,
					codexConversationStorageHomeDirectoryPath: reserved?.codexConversationStorageHomeDirectoryPath,
					agentNativeConversationSessionIdentity: reserved?.agentNativeConversationSessionIdentity ?? {
						sourceAgentId: input.agentId ?? "codex",
						nativeSessionId: "22222222-2222-4222-8222-222222222222",
						transcriptPath: null,
						observedAt: 2,
					},
				});
				live[input.taskId] = summary;
				liveProcessSessionIds.add(input.taskId);
				await mutateWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
					board: state.board,
					sessions: { ...state.sessions, [input.taskId]: summary },
					value: null,
				}));
				return { ok: true, summary };
			},
		);
		const sendTaskChatMessage = vi.fn(
			async (
				_scope: RuntimeTrpcWorkspaceScope,
				_input: RuntimeTaskChatSendRequest,
			): Promise<RuntimeTaskChatSendResponse> => ({
				ok: true,
				summary: null,
				terminalDelivery: { status: "delivered_and_submit_confirmed" as const, reason: null },
			}),
		);
		const coordinators: ReturnType<typeof createTaskMainSessionHandoverCoordinator>[] = [];
		const serializer = createTaskCardActionPerTaskCommandSerializer();
		const beforeLoadingScopedRuntimeConfig = vi.fn(async () => {});
		const broadcastState = vi.fn(async () => {});
		const hasConfirmedTurnCompletion = vi.fn<
			RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"]
		>(async () => false);
		let recoveryClock = Date.now();
		const queryReportAcceptance = vi.fn(
			async (input: Parameters<typeof queryCodexMainSessionHandoverReportAcceptance>[0]) => input.probe,
		);
		const prepareNativeFork = vi.fn(
			async (_input: Parameters<typeof prepareCodexMainSessionHandoverNativeFork>[0]) => ({
				nativeSessionId: "88888888-8888-4888-8888-888888888888",
				transcriptPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home", "sessions", "forked.jsonl"),
				codexConversationStorageHomeDirectoryPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home"),
				sourceCompletedTurnCount: 3,
			}),
		);
		const prepareRecoveryNativeFork = vi.fn(
			async (_input: Parameters<typeof prepareCodexMainSessionHandoverRecoveryNativeFork>[0]) => ({
				nativeSessionId: "99999999-9999-4999-8999-999999999999",
				transcriptPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home", "sessions", "recovery.jsonl"),
				codexConversationStorageHomeDirectoryPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home"),
				sourceCompletedTurnCount: 3,
			}),
		);
		const prepareTranscriptNativeFork = vi.fn(
			async (_input: Parameters<typeof prepareTaskMainSessionHandoverTranscriptNativeFork>[0]) => ({
				nativeSessionId: "88888888-8888-4888-8888-888888888888",
				transcriptPath: join(root.isolatedHomeDirectoryPath, "prepared-fork.jsonl"),
				sourceCompletedTurnCount: null,
				codexConversationStorageHomeDirectoryPath: undefined,
			}),
		);
		const acp = {
			hasLiveTaskSession: vi.fn((id: string) => liveProcessSessionIds.has(id)),
			getSummary: (id: string) => (live[id]?.sessionTransport === "acp_stdio_subprocess" ? live[id] : null),
			listSummaries: () =>
				Object.values(live).filter((summary) => summary.sessionTransport === "acp_stdio_subprocess"),
			listMessages: () => [],
			applyTaskConversationSessionMetadata: manager.applyTaskConversationSessionMetadata,
			stopTaskSession: vi.fn(async (id: string) => live[id] ?? null),
			stopTaskSessionForReclamation: vi.fn(),
		} as unknown as AcpTaskSessionService;
		const create = (agentAutonomousModeEnabled = true) => {
			const coordinator = createTaskMainSessionHandoverCoordinator({
				getAcpTaskSessionService: async () => acp,
				prepareTranscriptNativeFork,
				queryReportAcceptance,
				prepareNativeFork,
				prepareRecoveryNativeFork,
				now: () => recoveryClock,
				getTerminalManager: async () => manager,
				loadScopedRuntimeConfig: async () => {
					await beforeLoadingScopedRuntimeConfig();
					return { agentAutonomousModeEnabled };
				},
				hasConfirmedTurnCompletion,
				startTaskSession,
				sendTaskChatMessage,
				serializer,
				runCommand: async () => ({
					exitCode: 0,
					stdout: "现场工作区状态",
					stderr: "",
					combinedOutput: "",
					durationMs: 1,
				}),
				broadcastState,
				warn: vi.fn(),
			});
			coordinators.push(coordinator);
			return coordinator;
		};
		return {
			scope,
			liveProcessSessionIds,
			live,
			source,
			board,
			repository,
			manager,
			startTaskSession,
			sendTaskChatMessage,
			create,
			coordinators,
			beforeLoadingScopedRuntimeConfig,
			broadcastState,
			hasConfirmedTurnCompletion,
			queryReportAcceptance,
			prepareNativeFork,
			prepareRecoveryNativeFork,
			prepareTranscriptNativeFork,
			acp,
			advanceRecoveryClock: (milliseconds: number) => {
				recoveryClock += milliseconds;
			},
		};
	}
	const request = {
		taskId: "task-1",
		expectedMainTaskConversationSessionId: "task-1",
		requestId: "33333333-3333-4333-8333-333333333333",
		destination: { kind: "new_codex_session" as const },
		userContextNotes: "先检查真实实现",
		additionalPlanReferencePaths: [],
	};

	async function persistPendingBacklogStart(f: Awaited<ReturnType<typeof setup>>, launchMayHaveBegun: boolean) {
		const source = { ...f.live[f.source.taskId], runtimeSessionIncarnationId: globalThis.crypto.randomUUID() };
		f.live[source.taskId] = source;
		await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
			board: state.board,
			sessions: { ...state.sessions, [source.taskId]: source },
			value: null,
		}));
		await writeBacklogTaskStartReadinessOperation({
			schemaVersion: 1,
			workspaceId: f.scope.workspaceId,
			workspacePath: f.scope.workspacePath,
			taskId: source.taskId,
			taskIncarnationCreatedAtEpochMs: 1,
			acceptedAtEpochMs: 1,
			startRequested: true,
			acceptedStartRequest: { taskId: source.taskId },
			acceptedRequestOriginEvidence: {
				decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			},
			review: {
				operationId: globalThis.crypto.randomUUID(),
				phase: "waiting_for_evidence",
				summary: "等待原启动回执",
				updatedAtEpochMs: 1,
			},
			reports: [],
			completedReadOnlyRoundCount: 0,
			readOnlyEvidence: [],
			lastDependencyFingerprint: null,
			sameDependencyAttemptCount: 0,
			nextAttemptAtEpochMs: 1,
			agentProcessLaunchMayHaveBegunAtEpochMs: launchMayHaveBegun ? 1 : null,
			launchingSessionSnapshot: launchMayHaveBegun ? { ...source, startedAt: null } : null,
			initialPromptSha256: "a".repeat(64),
			appliedRevisionTaskFingerprint: null,
			failureHistory: [],
			previousWorkspaceIds: [],
			conditionOverrides: [],
		});
	}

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

	const maintainedHandoverAgentIds = ["claude", "codex", "cursor", "droid", "kiro", "kimi", "omp"] as const;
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
			recovered.start();
			await vi.waitFor(() => expect(f.startTaskSession).toHaveBeenCalledTimes(1), { timeout: 15_000 });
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

	it.each(["用户 Stop", "主绑定变化"] as const)("报告提交前 %s 时结算为确定未投递，重启不再发送", async (gate) =>
		fixture(async (f) => {
			const coordinator = f.create();
			let executionProhibited = false;
			f.broadcastState.mockImplementation(async () => {
				const card = findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board);
				if (executionProhibited || !card.taskMainSessionHandover?.reportAcceptanceProbe) return;
				executionProhibited = true;
				if (gate === "用户 Stop") await coordinator.pauseForExplicitStop(f.scope.workspaceId, "task-1");
				else
					await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
						board: {
							...state.board,
							columns: state.board.columns.map((column) => ({
								...column,
								cards: column.cards.map((entry) =>
									entry.id === "task-1" ? { ...entry, mainTaskConversationSessionId: "task-1" } : entry,
								),
							})),
						},
						value: null,
					}));
			});
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(executionProhibited).toBe(true);
			expect((await readReportDeliveryLedger(f))[0]).toMatchObject({
				terminal_delivery_status: "delivery_failed",
				terminal_delivery_failure_reason: "cancelled_before_delivery",
			});
			expect(
				(await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.classification,
			).toBe("execution_prohibited");
			await coordinator.close();
			f.advanceRecoveryClock(60_000);
			const resumed = f.create();
			resumed.start();
			await expect(resumed.retry(f.scope, { taskId: "task-1" })).rejects.toThrow();
			await resumed.close();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}),
	);

	it("真实 runtime 交接发送前门禁拒绝返回明确未提交证明，不触及 transport", async () =>
		fixture(async (f) => {
			const unexpectedTransportAccess = vi.fn(async (): Promise<never> => {
				throw new Error("发送前门禁拒绝后不应访问 transport");
			});
			const api = createRuntimeApi({
				getActiveWorkspaceId: () => f.scope.workspaceId,
				loadScopedRuntimeConfig: unexpectedTransportAccess,
				setActiveRuntimeConfig: vi.fn(),
				getScopedTerminalManager: unexpectedTransportAccess,
				getScopedAcpTaskSessionService: unexpectedTransportAccess,
				resolveInteractiveShellCommand: () => {
					throw new Error("发送前门禁拒绝后不应启动 shell");
				},
				runCommand: unexpectedTransportAccess,
				getUpdateStatus: vi.fn(),
				runUpdateNow: unexpectedTransportAccess,
			});
			const rejected = await api.sendTaskChatMessage(
				f.scope,
				{
					taskId: "task-1",
					text: "尚未请求交接，不应发送报告",
					source: "task_main_session_handover",
					idempotencyKey: `${request.requestId}:report:0`,
				},
				{ decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" } },
			);
			expect(rejected).toMatchObject({
				ok: false,
				terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
			});
			expect(unexpectedTransportAccess).not.toHaveBeenCalled();
		}));

	it.each([false, true])(
		"明确未提交回执允许保留失败账本并安全重试（重启=%s）",
		async (restart) =>
			fixture(async (f) => {
				f.sendTaskChatMessage.mockResolvedValueOnce({
					ok: false,
					summary: null,
					error: "尚未提交即被拒绝",
					terminalDelivery: { status: "delivery_failed", reason: "cancelled_before_delivery" },
				});
				const coordinator = f.create();
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				const firstFailure = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(firstFailure?.status).toBe("failed");
				expect((await readReportDeliveryLedger(f))[0]).toMatchObject({
					terminal_delivery_status: "delivery_failed",
					terminal_delivery_failure_reason: "cancelled_before_delivery",
				});
				f.advanceRecoveryClock(15_000);
				const resumed = restart ? f.create() : coordinator;
				if (restart) {
					await coordinator.close();
					resumed.start();
				}
				// 15 秒重验冷却由注入时钟控制；这里仅等待多次持久化后的终态可见，保留全部投递语义断言。
				try {
					await vi.waitFor(
						async () => {
							await resumed.sweep();
							expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
								"awaiting_user_message",
							);
						},
						{ timeout: 10_000 },
					);
				} catch (error) {
					const record = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
					throw new Error(
						`交接重试终态：${JSON.stringify({ status: record?.status, errorMessage: record?.errorMessage, automaticRecovery: record?.automaticRecovery, sendCalls: f.sendTaskChatMessage.mock.calls.length })}`,
						{ cause: error },
					);
				}
				const recovered = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(recovered?.failureHistory).toEqual(firstFailure?.failureHistory);
				expect(recovered?.reportDeliveryAttempt).toBe(1);
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
				expect(f.sendTaskChatMessage.mock.calls.map((call) => call[1].idempotencyKey)).toEqual([
					`${request.requestId}:report:0`,
					`${request.requestId}:report:1`,
				]);
				expect((await readReportDeliveryLedger(f)).map((entry) => entry.terminal_delivery_status)).toEqual([
					"delivery_failed",
					"delivered_and_submit_confirmed",
				]);
			}),
		20_000,
	);

	it.each(["抛出异常", "没有回执", "无回执的失败响应", "确认尚未完成"] as const)(
		"投递%s只读补证，结束请求后不假装仍在投递也不重发",
		async (outcome) =>
			fixture(async (f) => {
				if (outcome === "抛出异常") f.sendTaskChatMessage.mockRejectedValueOnce(new Error("提交结果未知"));
				else
					f.sendTaskChatMessage.mockResolvedValueOnce({
						ok: outcome !== "无回执的失败响应",
						summary: null,
						...(outcome === "确认尚未完成"
							? { terminalDelivery: { status: "accepted_pending_submit_confirmation" as const, reason: null } }
							: {}),
					});
				const coordinator = f.create();
				await coordinator.request(f.scope, request);
				await coordinator.sweep();
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed");
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
				expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed");
				await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("上次投递可能已经发生");
				expect((await readReportDeliveryLedger(f))[0]?.terminal_delivery_status).toBe(
					"accepted_pending_submit_confirmation",
				);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
					...input.probe,
					historicalAcceptanceEvidence: {
						sourceReference: "native-history:late-unknown-acceptance",
						observedAt: Date.now(),
					},
				}));
				const resumed = f.create();
				resumed.start();
				await vi.waitFor(async () =>
					expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
						"awaiting_user_message",
					),
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it.each([false, true])("排队回执等待完整报告接受证明，迟到证明接续且不重发（重启=%s）", async (restart) =>
		fixture(async (f) => {
			f.sendTaskChatMessage.mockResolvedValueOnce({
				ok: true,
				summary: null,
				terminalDelivery: { status: "delivered_queued_behind_active_agent_turn", reason: null },
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"report_delivery_pending",
			);
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			if (restart) await coordinator.close();
			f.advanceRecoveryClock(15_000);
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: {
					sourceReference: "native-history:late-queued-acceptance",
					observedAt: Date.now(),
				},
			}));
			const resumed = restart ? f.create() : coordinator;
			if (restart) resumed.start();
			await vi.waitFor(async () => {
				await resumed.sweep();
				expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
			});
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			expect((await readReportDeliveryLedger(f))[0]?.terminal_delivery_status).toBe(
				"delivered_queued_behind_active_agent_turn",
			);
		}),
	);

	async function readReportDeliveryLedger(f: Awaited<ReturnType<typeof setup>>) {
		const state = await loadWorkspaceState(f.scope.workspacePath);
		return await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath));
	}

	it("迟到的原生接受证明跨重启自动接续，原失败账本保留且不重发", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			f.advanceRecoveryClock(14_999);
			await coordinator.sweep();
			expect(f.queryReportAcceptance).toHaveBeenCalledOnce();
			await coordinator.close();
			f.advanceRecoveryClock(1);
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: { sourceReference: "native-history:late-acceptance", observedAt: Date.now() },
			}));
			const resumed = f.create();
			resumed.start();
			await vi.waitFor(async () =>
				expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				),
			);
			const recovered = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
			assert(recovered);
			expect(recovered.failureHistory?.length).toBeGreaterThan(0);
			expect(recovered.errorMessage).toBeNull();
			expect(recovered.reportAcceptanceProbe?.historicalAcceptanceEvidence?.sourceReference).toBe(
				"native-history:late-acceptance",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(
				(await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath))).find(
					(entry) => entry.task_id === failed.targetTaskConversationSessionId,
				)?.terminal_delivery_status,
			).toBe("delivery_failed");
		}));

	it("历史接受虽已确认，当前目录归属变化仍禁止接续并保留接受事实", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			f.live[failed.targetTaskConversationSessionId] = {
				...f.live[failed.targetTaskConversationSessionId],
				workspacePath: "/other-task-working-directory",
			};
			f.queryReportAcceptance.mockImplementationOnce(async (input) => ({
				...input.probe,
				historicalAcceptanceEvidence: {
					sourceReference: "historical-acceptance-before-ownership-drift",
					observedAt: Date.now(),
				},
			}));
			f.advanceRecoveryClock(15_000);
			await coordinator.sweep();
			const result = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(result?.status).toBe("failed");
			expect(result?.automaticRecovery?.classification).toBe("execution_prohibited");
			expect(result?.reportAcceptanceProbe?.historicalAcceptanceEvidence?.sourceReference).toBe(
				"historical-acceptance-before-ownership-drift",
			);
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it.each(["nativeHistoryCursor", "transcriptHistoryCursor"] as const)(
		"分页扫描跨重启继续，页尾仅完成一轮预算且外部变化后恢复：%s",
		async (cursorField) =>
			fixture(async (f) => {
				f.queryReportAcceptance.mockImplementation(async ({ probe }) => {
					const page = Number(probe[cursorField] ?? 0);
					return { ...probe, [cursorField]: page < 3 ? String(page + 1) : null };
				});
				const { coordinator, failed } = await failFirstReport(f);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				const resumed = f.create();
				resumed.start();
				await vi.waitFor(() => expect(f.queryReportAcceptance).toHaveBeenCalledTimes(2));
				await resumed.sweep();
				for (let page = 2; page < 12; page += 1) {
					f.advanceRecoveryClock(14_999);
					await resumed.sweep();
					expect(f.queryReportAcceptance).toHaveBeenCalledTimes(page);
					f.advanceRecoveryClock(1);
					await resumed.sweep();
				}
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(12);
				const exhausted = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(exhausted?.automaticRecovery?.attemptCount).toBe(3);
				expect(exhausted?.automaticRecovery?.nextAttemptAt).toBeNull();
				f.advanceRecoveryClock(60_000);
				await resumed.sweep();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(12);
				f.live[failed.targetTaskConversationSessionId] = {
					...f.live[failed.targetTaskConversationSessionId],
					runtimeSessionIncarnationId: "changed-native-control-generation",
				};
				f.queryReportAcceptance.mockImplementationOnce(async ({ probe }) => ({
					...probe,
					historicalAcceptanceEvidence: { sourceReference: "native-history:new-evidence", observedAt: Date.now() },
				}));
				await resumed.sweep();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(13);
				expect((await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it.each(["重复游标", "循环游标", "读取错误"] as const)(
		"分页进度异常不得无限续期，跨重启保留预算和循环历史：%s",
		async (scenario) =>
			fixture(async (f) => {
				f.queryReportAcceptance.mockImplementation(async ({ probe }) => {
					if (scenario === "读取错误") throw new Error("原生历史暂不可读");
					return {
						...probe,
						transcriptHistoryCursor: scenario === "循环游标" && probe.transcriptHistoryCursor === "a" ? "b" : "a",
					};
				});
				const { coordinator } = await failFirstReport(f);
				await coordinator.close();
				f.advanceRecoveryClock(15_000);
				const resumed = f.create();
				resumed.start();
				await vi.waitFor(() => expect(f.queryReportAcceptance).toHaveBeenCalledTimes(2));
				await resumed.sweep();
				for (let retry = 0; retry < 10; retry += 1) {
					f.advanceRecoveryClock(15_000);
					await resumed.sweep();
				}
				const exhausted = (await resumed.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(exhausted?.automaticRecovery?.attemptCount).toBe(3);
				expect(exhausted?.automaticRecovery?.nextAttemptAt).toBeNull();
				expect(f.queryReportAcceptance).toHaveBeenCalledTimes(
					scenario === "循环游标" ? 7 : scenario === "重复游标" ? 4 : 3,
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);

	it("同一证据最多补查三次，预算跨重启保留；证据变化后自动恢复", async () =>
		fixture(async (f) => {
			const { coordinator, failed } = await failFirstReport(f);
			for (let index = 0; index < 2; index++) {
				f.advanceRecoveryClock(15_000);
				await coordinator.sweep();
			}
			expect(f.queryReportAcceptance).toHaveBeenCalledTimes(3);
			await coordinator.close();
			f.advanceRecoveryClock(60_000);
			const resumed = f.create();
			resumed.start();
			await vi.waitFor(async () =>
				expect(
					(await resumed.getStatus(f.scope, { taskId: "task-1" })).record?.automaticRecovery?.attemptCount,
				).toBe(3),
			);
			await resumed.sweep();
			expect(f.queryReportAcceptance).toHaveBeenCalledTimes(3);
			f.live[failed.targetTaskConversationSessionId] = {
				...f.live[failed.targetTaskConversationSessionId],
				runtimeSessionIncarnationId: "new-native-control-generation",
			};
			await vi.waitFor(async () => {
				await resumed.sweep();
				expect(
					f.queryReportAcceptance,
					JSON.stringify((await resumed.getStatus(f.scope, { taskId: "task-1" })).record),
				).toHaveBeenCalledTimes(4);
			});
			expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
		}));

	it("用户 Stop 可中断切主前的异步准备，重启或重试都不能自行接续", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			f.beforeLoadingScopedRuntimeConfig.mockImplementationOnce(
				async () => await coordinator.pauseForExplicitStop(f.scope.workspaceId, "task-1"),
			);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			const stopped = await coordinator.getStatus(f.scope, { taskId: "task-1" });
			expect(stopped.record?.automaticRecovery?.classification).toBe("execution_prohibited");
			f.advanceRecoveryClock(60_000);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("Stop");
		}));

	function findFixtureTaskCard(board: RuntimeBoardData) {
		const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === "task-1");
		if (!card) throw new Error("隔离任务卡缺失");
		return card;
	}

	async function failFirstReport(f: Awaited<ReturnType<typeof setup>>) {
		f.sendTaskChatMessage.mockResolvedValueOnce({
			ok: true,
			summary: null,
			terminalDelivery: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
		});
		const coordinator = f.create();
		await coordinator.request(f.scope, request);
		await coordinator.sweep();
		await coordinator.sweep();
		const failed = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
		if (!failed || failed.status !== "failed") throw new Error("应保留首次交接失败现场");
		return {
			coordinator,
			failed,
			recoveryInput: {
				taskId: "task-1",
				expectedHandoverId: failed.handoverId,
				expectedReportDeliveryAttempt: failed.reportDeliveryAttempt,
				requestId: "44444444-4444-4444-8444-444444444444",
				acknowledgePossibleDuplicateReport: true as const,
			},
		};
	}

	it("显式恢复新建接任会话，重复确认幂等，原会话、材料与失败账本均保留", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			await expect(coordinator.retry(f.scope, { taskId: "task-1" })).rejects.toThrow("上次投递可能已经发生");
			const originalState = await loadWorkspaceState(f.scope.workspacePath);
			const first = await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			const duplicate = await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			expect(duplicate.record?.targetTaskConversationSessionId).toBe(first.record?.targetTaskConversationSessionId);
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const card = findFixtureTaskCard(state.board);
			expect(card.mainTaskConversationSessionId).not.toBe(failed.targetTaskConversationSessionId);
			expect(card.taskMainSessionHandover?.status).toBe("awaiting_user_message");
			expect(card.taskMainSessionHandover?.reportDeliveryAttempt).toBe(1);
			expect(card.taskMainSessionHandover?.materialDirectoryPath).toBe(failed.materialDirectoryPath);
			expect(state.sessions["task-1"].agentNativeConversationSessionIdentity).toEqual(
				originalState.sessions["task-1"].agentNativeConversationSessionIdentity,
			);
			expect(state.sessions[failed.targetTaskConversationSessionId].agentNativeConversationSessionIdentity).toEqual(
				originalState.sessions[failed.targetTaskConversationSessionId].agentNativeConversationSessionIdentity,
			);
			const recovery = card.taskMainSessionHandover?.recoveryReceipts?.[0];
			expect(recovery?.requestId).toBe(recoveryInput.requestId);
			const receipt = JSON.parse(await readFile(recovery?.receiptFilePath as string, "utf8"));
			expect(receipt.previousHandoverRecord).toEqual(failed);
			const ledger = await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath));
			expect(ledger.find((entry) => entry.task_id === failed.targetTaskConversationSessionId)).toMatchObject({
				terminal_delivery_status: "delivery_failed",
				terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted",
			});
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("不同恢复请求并发时仅一个取得主绑定，过期确认不创建额外会话", async () =>
		fixture(async (f) => {
			const { coordinator, recoveryInput } = await failFirstReport(f);
			const outcomes = await Promise.allSettled([
				coordinator.recoverWithNewCodexSession(f.scope, recoveryInput),
				f.create().recoverWithNewCodexSession(f.scope, {
					...recoveryInput,
					requestId: "55555555-5555-4555-8555-555555555555",
				}),
			]);
			expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
			expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(2);
		}));

	it("切主前收到迟到身份 hook 时保留最新旧会话身份，不写回先前快照", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			const targetId = failed.targetTaskConversationSessionId;
			const latestNativeId = "77777777-7777-4777-8777-777777777777";
			f.beforeLoadingScopedRuntimeConfig.mockImplementationOnce(async () => {
				f.live[targetId] = {
					...f.live[targetId],
					lastOutputAt: 123,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId: latestNativeId,
						transcriptPath: null,
						observedAt: 123,
					},
				};
			});
			await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(state.sessions[targetId].agentNativeConversationSessionIdentity?.nativeSessionId).toBe(latestNativeId);
			expect(state.sessions[targetId].lastOutputAt).toBe(123);
		}));

	it("恢复凭据已落盘但主绑定尚未切换时，重启后复用预留目标", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			await coordinator.close();
			const reservedTarget = "task-conversation-session-66666666-6666-4666-8666-666666666666";
			const directory = join(failed.materialDirectoryPath as string, "recovery-attempts");
			mkdirSync(directory, { recursive: true });
			const receiptFilePath = join(directory, `${recoveryInput.requestId}.json`);
			writeFileSync(
				receiptFilePath,
				JSON.stringify({
					taskId: "task-1",
					requestId: recoveryInput.requestId,
					replacedTargetTaskConversationSessionId: failed.targetTaskConversationSessionId,
					replacementTargetTaskConversationSessionId: reservedTarget,
					previousReportDeliveryAttempt: 0,
					receiptFilePath,
					createdAt: Date.now(),
					previousHandoverRecord: failed,
				}),
			);
			const recovered = f.create();
			await recovered.recoverWithNewCodexSession(f.scope, recoveryInput);
			await recovered.sweep();
			expect(
				(await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.targetTaskConversationSessionId,
			).toBe(reservedTarget);
			expect(f.startTaskSession.mock.calls[1][1].taskId).toBe(reservedTarget);
		}));

	it("重建绑定后首次启动失败，重启不重放旧汇报，确定未投递的新目标可重试", async () =>
		fixture(async (f) => {
			const { coordinator, recoveryInput } = await failFirstReport(f);
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "模拟重建后首次启动失败" });
			await coordinator.recoverWithNewCodexSession(f.scope, recoveryInput);
			await coordinator.sweep();
			const beforeRestart = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
			expect(beforeRestart?.status).toBe("failed");
			await coordinator.close();
			const recovered = f.create();
			await recovered.sweep();
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
			const duplicate = await recovered.recoverWithNewCodexSession(f.scope, recoveryInput);
			expect(duplicate.record?.targetTaskConversationSessionId).toBe(beforeRestart?.targetTaskConversationSessionId);
			await recovered.retry(f.scope, { taskId: "task-1" });
			await recovered.sweep();
			await recovered.sweep();
			expect(f.startTaskSession.mock.calls[2][1].taskId).toBe(beforeRestart?.targetTaskConversationSessionId);
			expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(2);
		}));

	it("旧接任会话仍在生成时拒绝重建，保持主绑定和会话历史", async () =>
		fixture(async (f) => {
			const { coordinator, failed, recoveryInput } = await failFirstReport(f);
			f.live[failed.targetTaskConversationSessionId] = mergeSummaryWithFacets(
				f.live[failed.targetTaskConversationSessionId],
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			await expect(coordinator.recoverWithNewCodexSession(f.scope, recoveryInput)).rejects.toThrow("仍在生成");
			const state = await loadWorkspaceState(f.scope.workspacePath);
			expect(findFixtureTaskCard(state.board).mainTaskConversationSessionId).toBe(
				failed.targetTaskConversationSessionId,
			);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
		}));

	it("默认新建 Codex，保留 Claude 历史与权限，报告后等待；旧整板保存不能夺回主绑定", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			const preview = await coordinator.prepare(f.scope, { taskId: "task-1" });
			expect(preview.material.lastAgentMessage?.text).toContain("已完成第一部分");
			expect(preview.material.planReferences).toHaveLength(1);
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			let state = await loadWorkspaceState(f.scope.workspacePath);
			const card = state.board.columns.flatMap((column) => column.cards)[0];
			expect(card.mainTaskConversationSessionId).toMatch(/^task-conversation-session-/u);
			expect(card.taskMainSessionHandover?.status).toBe("awaiting_user_message");
			expect(state.sessions["task-1"].agentId).toBe("claude");
			expect(state.sessions["task-1"].agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
				f.source.agentNativeConversationSessionIdentity?.nativeSessionId,
			);
			expect(state.sessions[card.mainTaskConversationSessionId as string].agentId).toBe("codex");
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				prompt: "",
			});
			expect(f.sendTaskChatMessage.mock.calls[0][1].text).toContain("/plan KANBAN_MAIN_SESSION_HANDOVER_REPORT:");
			expect(
				await readFile(join(card.taskMainSessionHandover?.materialDirectoryPath as string, "HANDOVER.md"), "utf8"),
			).toContain("先检查真实实现");
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			await saveWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: f.board,
				sessions: { "task-1": f.source },
			});
			state = await loadWorkspaceState(f.scope.workspacePath);
			expect(state.board.columns.flatMap((column) => column.cards)[0].mainTaskConversationSessionId).toBe(
				card.mainTaskConversationSessionId,
			);
			expect(state.sessions[card.mainTaskConversationSessionId as string]).toBeDefined();
			const targetSession = state.sessions[card.mainTaskConversationSessionId as string];
			await saveWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, {
				board: f.board,
				sessions: {
					"task-1": f.source,
					[targetSession.taskId]: { ...targetSession, taskConversationSessionMetadata: undefined },
				},
			});
			const afterLegacyMetadataSave = await loadWorkspaceState(f.scope.workspacePath);
			expect(afterLegacyMetadataSave.sessions[targetSession.taskId].taskConversationSessionMetadata).toMatchObject({
				workspaceTaskId: "task-1",
				taskConversationSessionRole: "main",
				taskConversationSessionRoleAtCreation: "task_collaborator",
			});

			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: card.mainTaskConversationSessionId as string,
				promptText: "KANBAN_MAIN_SESSION_HANDOVER_REPORT:首轮材料",
			});
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"awaiting_user_message",
			);
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: card.mainTaskConversationSessionId as string,
				promptText: "继续检查下一部分",
			});
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("completed");
		}));

	it("Last turn 真实差异跟随持久主绑定，兼容旧卡并且不回退到前主 checkpoint", async () =>
		fixture(async (f) => {
			const api = createWorkspaceApi({
				ensureTerminalManagerForWorkspace: async () => f.manager,
				loadScopedRuntimeConfig: vi.fn(),
				broadcastRuntimeWorkspaceStateUpdated: vi.fn(),
				broadcastRuntimeProjectsUpdated: vi.fn(),
				buildWorkspaceStateSnapshot: vi.fn(),
				listProjectRuntimeSessionSummaries: () => Object.values(f.live),
			});
			const changePath = join(f.scope.workspacePath, "last-turn-implementation.txt");
			const checkpoint = (sessionId: string, turn: number, text: string) => {
				writeFileSync(changePath, text);
				const commit = f.repository.commitAllRepositoryFilesAtDate({
					message: `${sessionId} 第 ${turn} 轮`,
					authorAndCommitterIsoDate: "2026-10-18T00:00:00Z",
				});
				return { turn, ref: `refs/kanban/checkpoints/${sessionId}/turn/${turn}`, commit, createdAt: turn };
			};
			f.live["task-1"] = {
				...f.source,
				previousTurnCheckpoint: checkpoint("task-1", 1, "Claude 前一轮"),
				latestTurnCheckpoint: checkpoint("task-1", 2, "Claude 最新轮"),
			};
			const loadLastTurn = () =>
				api.loadChanges(f.scope, { taskId: "task-1", baseRef: "main", worktreeMode: "inplace", mode: "last_turn" });
			const legacyDiff = await loadLastTurn();
			expect(legacyDiff.repoRoot).toBe(f.scope.workspacePath);
			expect(legacyDiff.files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Claude 前一轮", newText: "Claude 最新轮" },
			]);

			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.sweep();
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const card = state.board.columns.flatMap((column) => column.cards)[0];
			const mainSessionId = card.mainTaskConversationSessionId as string;
			expect(mainSessionId).not.toBe("task-1");
			f.live[mainSessionId] = {
				...f.live[mainSessionId],
				previousTurnCheckpoint: checkpoint(mainSessionId, 1, "Codex 前一轮"),
				latestTurnCheckpoint: checkpoint(mainSessionId, 2, "Codex 最新轮"),
			};
			const handedOverDiff = await loadLastTurn();
			expect(handedOverDiff.repoRoot).toBe(f.scope.workspacePath);
			expect(handedOverDiff.files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Codex 前一轮", newText: "Codex 最新轮" },
			]);

			f.live[mainSessionId] = mergeSummaryWithFacets(f.live[mainSessionId], {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			writeFileSync(changePath, "Codex 正在实现");
			expect((await loadLastTurn()).files).toMatchObject([
				{ path: "last-turn-implementation.txt", oldText: "Codex 最新轮", newText: "Codex 正在实现" },
			]);

			f.live[mainSessionId] = {
				...f.live[mainSessionId],
				previousTurnCheckpoint: null,
				latestTurnCheckpoint: null,
			};
			expect((await loadLastTurn()).files).toEqual([]);
		}));

	it("等待源会话结束生成，关闭协调器并重建后仍会自动交接", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
				"waiting_for_sessions_to_stop",
			);
			await coordinator.close();
			f.live["task-1"] = mergeSummaryWithFacets(f.live["task-1"], {
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			});
			const recovered = f.create();
			recovered.start();
			await vi.waitFor(() => expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1), { timeout: 15_000 });
			await vi.waitFor(async () => {
				await recovered.sweep();
				expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
					"awaiting_user_message",
				);
			});
		}));

	it("忙碌时取消不会启动 Codex，原主会话保持绑定", async () =>
		fixture(async (f) => {
			f.live["task-1"] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			await coordinator.request(f.scope, request);
			await coordinator.sweep();
			await coordinator.cancel(f.scope, { taskId: "task-1" });
			await coordinator.sweep();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("cancelled");
			expect(resolveSessionFacets(f.live["task-1"]).turnOwner).toBe("agent");
		}));
	const existingPeerAgentIds = ["claude", "codex", "cursor", "kimi", "omp"] as const;
	function installExistingPeer(
		f: Awaited<ReturnType<typeof setup>>,
		agentId: (typeof existingPeerAgentIds)[number],
		sessionTransport: "pty_terminal" | "acp_stdio_subprocess" = "pty_terminal",
	) {
		const peer = runtimeTaskSessionSummarySchema.parse({
			...f.source,
			taskId: "selected-peer",
			agentId,
			sessionTransport,
			agentNativeConversationSessionIdentity: {
				sourceAgentId: agentId,
				nativeSessionId: "selected-exact-native-id",
				transcriptPath: null,
				observedAt: 2,
			},
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-1",
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionRoleAtCreation: "task_collaborator",
				taskConversationSessionContextSource: "forked_from_main_current_turn",
				parentTaskConversationSessionId: "task-1",
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: `既有 ${agentId}`,
				taskConversationSessionLaunchSettings: {
					taskAgentPermissionMode: "ask_for_every_tool_use",
					startInPlanMode: false,
					sessionTransport,
					terminalAgentModelOverrideSettings:
						agentId === "omp"
							? undefined
							: {
									agentId,
									modelId: agentId === "cursor" ? "auto" : "peer-own-model",
								},
				},
			},
		});
		f.live[peer.taskId] = peer;
		return peer;
	}
	const existingTargetCases = existingPeerAgentIds.flatMap((agentId) =>
		(agentId === "omp" ? (["pty_terminal", "acp_stdio_subprocess"] as const) : (["pty_terminal"] as const)).flatMap(
			(sessionTransport) => [true, false].map((live) => ({ agentId, sessionTransport, live })),
		),
	);
	it.each(
		existingPeerAgentIds.flatMap((sourceAgentId) =>
			existingTargetCases.map((target) => ({ sourceAgentId, ...target })),
		),
	)(
		"$sourceAgentId → 既有 $agentId/$sessionTransport（活体=$live）保留身份与独立设置，不再次 fork",
		async ({ sourceAgentId, agentId, sessionTransport, live }) =>
			fixture(async (f) => {
				f.live["task-1"] = {
					...f.source,
					agentId: sourceAgentId,
					agentNativeConversationSessionIdentity: {
						sourceAgentId,
						nativeSessionId: "source-native-id",
						transcriptPath: null,
						observedAt: 1,
					},
				};
				const peer = installExistingPeer(f, agentId, sessionTransport);
				if (live) f.liveProcessSessionIds.add(peer.taskId);
				const coordinator = f.create();
				const input = {
					...request,
					destination: {
						kind: "existing_agent_session" as const,
						agentId,
						taskConversationSessionId: peer.taskId,
					},
				};
				await coordinator.request(f.scope, input);
				await coordinator.request(f.scope, input);
				await coordinator.sweep();
				await coordinator.sweep();
				const record = (await coordinator.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
				expect(record?.existingTargetSessionBinding).toMatchObject({
					agentId,
					nativeSessionId: "selected-exact-native-id",
					sessionTransport,
					launchSettingsSnapshot: JSON.parse(
						JSON.stringify(peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings),
					),
				});
				expect(f.startTaskSession).toHaveBeenCalledTimes(live ? 0 : 1);
				if (!live)
					expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
						taskId: peer.taskId,
						agentId,
						priorAgentConversationResumption: {
							resumptionCause: "main_session_handover_existing_target_resume" as const,
						},
						expectedExistingMainSessionHandoverTargetBinding: record?.existingTargetSessionBinding,
						requestedAgentSessionTransport: sessionTransport,
						startInPlanMode: false,
						taskAgentPermissionMode: "ask_for_every_tool_use",
						terminalAgentModelOverrideSettings:
							peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings
								?.terminalAgentModelOverrideSettings,
					});
				expect(f.manager.stopTaskSession).not.toHaveBeenCalled();
				expect(f.acp.stopTaskSession).not.toHaveBeenCalled();
				expect(f.prepareNativeFork).not.toHaveBeenCalled();
				expect(f.prepareTranscriptNativeFork).not.toHaveBeenCalled();
				expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
				expect(f.sendTaskChatMessage.mock.calls[0][1].taskId).toBe(peer.taskId);
				expect(f.live[peer.taskId].taskConversationSessionMetadata?.taskConversationSessionLaunchSettings).toEqual(
					peer.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings,
				);
			}),
	);
	it.each(
		(["pty_terminal", "acp_stdio_subprocess"] as const).flatMap((sessionTransport) =>
			(["exploratory", "operational", undefined] as const).map((taskConversationMode) => ({
				sessionTransport,
				taskConversationMode,
			})),
		),
	)(
		"冷恢复 $sessionTransport peer 保留 $taskConversationMode 会话模式与固定绑定",
		async ({ sessionTransport, taskConversationMode }) =>
			fixture(async (f) => {
				const peer = installExistingPeer(f, "omp", sessionTransport);
				f.live[peer.taskId] = { ...peer, taskConversationMode };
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
				// 模拟跨运行时恢复：服务注册表为空，只保留接单时持久化的 peer。
				delete f.live[peer.taskId];
				f.live["task-1"] = f.source;
				const recovered = f.create();
				recovered.start();
				await vi.waitFor(
					async () => {
						await recovered.sweep();
						expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
							"awaiting_user_message",
						);
					},
					{ timeout: 10_000 },
				);
				const expectedMode = taskConversationMode ?? "operational";
				expect(f.live[peer.taskId]?.taskConversationMode ?? "operational").toBe(expectedMode);
				const record = (await recovered.getStatus(f.scope, { taskId: "task-1" })).record;
				expect(record?.status, record?.errorMessage ?? undefined).toBe("awaiting_user_message");
				expect(record?.existingTargetSessionBinding).toMatchObject({ taskConversationMode: expectedMode });
				expect(f.startTaskSession).toHaveBeenCalledOnce();
				expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
					taskId: peer.taskId,
					taskConversationMode: expectedMode,
					requestedAgentSessionTransport: sessionTransport,
					priorAgentConversationResumption: {
						resumptionCause: "main_session_handover_existing_target_resume" as const,
					},
				});
				expect(f.live[peer.taskId]?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(
					"selected-exact-native-id",
				);
				expect(f.sendTaskChatMessage).toHaveBeenCalledOnce();
			}),
	);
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
				recovered.start();
				await vi.waitFor(
					async () => {
						await recovered.sweep();
						expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
							"awaiting_user_message",
						);
					},
					{ timeout: 10_000 },
				);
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
				recovered.start();
				await vi.waitFor(
					async () => {
						await recovered.sweep();
						expect(f.sendTaskChatMessage).toHaveBeenCalledTimes(1);
					},
					{ timeout: 5000 },
				);
				expect(f.startTaskSession).not.toHaveBeenCalled();
			}),
	);
	const existingMainSessionHandoverPeerBindingFieldsRevalidatedDuringMaterialPreparation = [
		"nativeSessionId",
		"workspacePath",
		"sessionTransport",
		"settings",
		"ownership",
		"taskConversationMode",
	] as const;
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
			recovered.start();
			await vi.waitFor(
				async () => {
					await recovered.sweep();
					expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
						"awaiting_user_message",
					);
				},
				{ timeout: 10_000 },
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
			recovered.start();
			await vi.waitFor(
				async () => {
					await recovered.sweep();
					expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
						"awaiting_user_message",
					);
				},
				{ timeout: 10_000 },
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
			recovered.start();
			await vi.waitFor(async () =>
				expect((await recovered.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe("failed"),
			);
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
				coordinator.start();
				await vi.waitFor(
					async () => {
						expect((await coordinator.getStatus(f.scope, { taskId: "task-1" })).record?.status).toBe(
							"awaiting_user_message",
						);
					},
					{ timeout: 10_000 },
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
