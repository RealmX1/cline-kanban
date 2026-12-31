import { EventEmitter, once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";
import type { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { writeBacklogTaskStartReadinessOperation } from "../../../src/backlog-task-start-readiness/backlog-task-start-readiness-operation-store";
import {
	type RuntimeBoardData,
	type RuntimeTaskChatSendRequest,
	type RuntimeTaskChatSendResponse,
	type RuntimeTaskSessionStartRequest,
	type RuntimeTaskSessionStartResponse,
	type RuntimeTaskSessionSummary,
	runtimeTaskSessionSummarySchema,
} from "../../../src/core/api-contract";
import {
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
} from "../../../src/core/task-message-injection-ledger";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import type {
	prepareCodexMainSessionHandoverNativeFork,
	prepareCodexMainSessionHandoverRecoveryNativeFork,
} from "../../../src/server/codex-main-session-handover-native-fork";
import { createTaskMainSessionHandoverCoordinator } from "../../../src/server/task-main-session-handover-coordinator";
import type { prepareTaskMainSessionHandoverTranscriptNativeFork } from "../../../src/server/task-main-session-handover-native-fork";
import type { queryCodexMainSessionHandoverReportAcceptance } from "../../../src/server/task-main-session-handover-report-acceptance";
import type { TaskMainSessionHandoverStartContext } from "../../../src/server/task-main-session-handover-start-eligibility";
import type { RecoverableHookReviewLifecycleEventDeliveries } from "../../../src/state/recoverable-hook-review-lifecycle-event-deliveries";
import { TaskMessageDraftStore } from "../../../src/state/task-message-draft-store";
import {
	loadPersistedWorkspaceStateById,
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
	saveWorkspaceState,
} from "../../../src/state/workspace-state";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import type { RuntimeTrpcWorkspaceScope } from "../../../src/trpc/app-router";
import { createTaskCardActionPerTaskCommandSerializer } from "../../../src/trpc/task-card-action-per-task-command-serializer";
import * as git from "../../../src/workspace/git-utils";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../../utilities/task-mutation-intent-for-test-fixture";

// 仅矩阵中不关心 Git 的组合使用。保留独立 HOME、真实快照事务与报告账本。
function useFixedGitMetadata(repositoryPath: string) {
	const metadata = new Map([
		["rev-parse --show-toplevel", repositoryPath],
		["symbolic-ref --quiet --short HEAD", "main"],
		[
			"for-each-ref --sort=-committerdate --format=%(refname:short)%09%(committerdate:iso-strict) refs/heads",
			"main\t2026-10-18T00:00:00Z",
		],
		["symbolic-ref --quiet --short refs/remotes/origin/HEAD", ""],
	]);
	const probe = vi.spyOn(git, "runGit").mockImplementation(async (cwd, args, options) => {
		const stdout = metadata.get(args.join(" "));
		if (cwd !== repositoryPath || options !== undefined || stdout === undefined)
			throw new Error(`隔离交接矩阵出现未预期的 Git 操作：${args.join(" ")}`);
		return { ok: Boolean(stdout), exitCode: stdout ? 0 : 1, stdout, stderr: "", output: stdout, error: null };
	});
	return () => probe.mockRestore();
}

type GitFixtureMode = "real" | "metadata-only";

export async function fixture(
	run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>,
	gitMode: GitFixtureMode = "real",
) {
	const root = createIsolatedGitTestWorkspaceFixture();
	const previousHome = process.env.HOME;
	const previousProfile = process.env.USERPROFILE;
	process.env.HOME = root.isolatedHomeDirectoryPath;
	process.env.USERPROFILE = root.isolatedHomeDirectoryPath;
	let context: Awaited<ReturnType<typeof setup>> | undefined;
	const restore =
		gitMode === "metadata-only"
			? useFixedGitMetadata(join(root.ownedIntegrationProjectsDirectoryPath, "handover-project"))
			: null;
	try {
		context = await setup(root, gitMode);
		await run(context);
	} finally {
		try {
			if (context) for (const coordinator of context.coordinators) await coordinator.close();
		} finally {
			restore?.();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousProfile === undefined) delete process.env.USERPROFILE;
			else process.env.USERPROFILE = previousProfile;
			root.cleanup();
		}
	}
}

async function setup(root: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>, gitMode: GitFixtureMode = "real") {
	const repositoryPath = join(root.ownedIntegrationProjectsDirectoryPath, "handover-project");
	mkdirSync(repositoryPath, { recursive: true });
	const repository =
		gitMode === "real"
			? root.createNonBareRepositoryAtOwnedPath({ repositoryPath, initialBranchName: "main" })
			: null;

	writeFileSync(join(repositoryPath, "implementation.txt"), "已经实现的内容\n");
	repository?.commitAllRepositoryFilesAtDate({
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
	// 初始化及模拟启动都使用本例已登记的工作区。每次按路径读会再派生一组 Git 元数据探测。
	const { workspaceId } = await loadWorkspaceContext(repositoryPath);
	await saveWorkspaceState(repositoryPath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, { board, sessions: live });
	const scope = { workspaceId, workspacePath: repositoryPath };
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
			const reserved = (await loadPersistedWorkspaceStateById(workspaceId)).sessions[input.taskId];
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
	const recoveryEvents = new EventEmitter();
	const recoveryWarnings = new WeakMap<ReturnType<typeof createTaskMainSessionHandoverCoordinator>, string>();
	const hasConfirmedTurnCompletion = vi.fn<
		RecoverableHookReviewLifecycleEventDeliveries["hasConfirmedTurnCompletion"]
	>(async () => false);
	let recoveryClock = Date.now();
	const readRecoveryClock = vi.fn(() => recoveryClock);
	const queryReportAcceptance = vi.fn(
		async (input: Parameters<typeof queryCodexMainSessionHandoverReportAcceptance>[0]) => input.probe,
	);
	const prepareNativeFork = vi.fn(async (_input: Parameters<typeof prepareCodexMainSessionHandoverNativeFork>[0]) => ({
		nativeSessionId: "88888888-8888-4888-8888-888888888888",
		transcriptPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home", "sessions", "forked.jsonl"),
		codexConversationStorageHomeDirectoryPath: join(root.isolatedHomeDirectoryPath, "bound-codex-home"),
		sourceCompletedTurnCount: 3,
	}));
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
		listSummaries: () => Object.values(live).filter((summary) => summary.sessionTransport === "acp_stdio_subprocess"),
		listMessages: () => [],
		applyTaskConversationSessionMetadata: manager.applyTaskConversationSessionMetadata,
		stopTaskSession: vi.fn(async (id: string) => live[id] ?? null),
		stopTaskSessionForReclamation: vi.fn(),
	} as unknown as AcpTaskSessionService;
	const drafts = new TaskMessageDraftStore(join(root.isolatedHomeDirectoryPath, "drafts.json"), lockedFileSystem);
	const create = (
		agentAutonomousModeEnabled = true,
		ompAgentSessionTransportForNewTasks?: "acp_stdio_subprocess" | "pty_terminal",
	) => {
		const coordinator = createTaskMainSessionHandoverCoordinator({
			drafts,
			getAcpTaskSessionService: async () => acp,
			prepareTranscriptNativeFork,
			queryReportAcceptance,
			prepareNativeFork,
			prepareRecoveryNativeFork,
			now: readRecoveryClock,
			getTerminalManager: async () => manager,
			loadScopedRuntimeConfig: async () => {
				await beforeLoadingScopedRuntimeConfig();
				return { agentAutonomousModeEnabled, ompAgentSessionTransportForNewTasks };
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
			broadcastState: () => {
				recoveryEvents.emit("persisted", coordinator);
				return broadcastState();
			},
			warn: (message) => {
				recoveryWarnings.set(coordinator, message);
			},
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
		drafts,
		create,
		// 只用于预期重启后有写入的场景。先等协调器自行读取索引并落盘，再加入正在进行的
		// sweep，避免在索引就绪前空跑、轮询状态，或在异步写回结束前推进恢复时钟。
		async startAndWaitForRecovery(coordinator: ReturnType<typeof create>, timeoutMs = 10_000) {
			const persisted = once(recoveryEvents, "persisted", { signal: AbortSignal.timeout(timeoutMs) }).catch(
				(cause) => {
					const warning = recoveryWarnings.get(coordinator) ?? "没有收到恢复告警";
					throw new Error(`等待交接恢复首次写回超时（${timeoutMs}ms）：${warning}`, { cause });
				},
			);
			coordinator.start();
			const [writer] = await persisted;
			if (writer !== coordinator) throw new Error("另一个交接协调器在恢复期间仍在写入");
			await coordinator.sweep();
		},
		coordinators,
		beforeLoadingScopedRuntimeConfig,
		broadcastState,
		hasConfirmedTurnCompletion,
		queryReportAcceptance,
		prepareNativeFork,
		prepareRecoveryNativeFork,
		prepareTranscriptNativeFork,
		acp,
		readRecoveryClock,
		advanceRecoveryClock: (milliseconds: number) => {
			recoveryClock += milliseconds;
		},
	};
}

export const request = {
	taskId: "task-1",
	expectedMainTaskConversationSessionId: "task-1",
	requestId: "33333333-3333-4333-8333-333333333333",
	destination: { kind: "new_codex_session" as const },
	userContextNotes: "先检查真实实现",
	additionalPlanReferencePaths: [],
};

export async function persistPendingBacklogStart(f: Awaited<ReturnType<typeof setup>>, launchMayHaveBegun: boolean) {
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

export const maintainedHandoverAgentIds = ["claude", "codex", "cursor", "droid", "kiro", "kimi", "omp"] as const;

export async function readReportDeliveryLedger(f: Awaited<ReturnType<typeof setup>>) {
	const state = await loadWorkspaceState(f.scope.workspacePath);
	return await readTaskMessageInjectionLedger(getTaskMessageInjectionLedgerPath(state.statePath));
}

export function findFixtureTaskCard(board: RuntimeBoardData) {
	const card = board.columns.flatMap((column) => column.cards).find((entry) => entry.id === "task-1");
	if (!card) throw new Error("隔离任务卡缺失");
	return card;
}

export async function failFirstReport(f: Awaited<ReturnType<typeof setup>>) {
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

export const existingPeerAgentIds = ["claude", "codex", "cursor", "kimi", "omp"] as const;

export function installExistingPeer(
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

export const existingTargetCases = existingPeerAgentIds.flatMap((agentId) =>
	(agentId === "omp" ? (["pty_terminal", "acp_stdio_subprocess"] as const) : (["pty_terminal"] as const)).flatMap(
		(sessionTransport) => [true, false].map((live) => ({ agentId, sessionTransport, live })),
	),
);

export const existingMainSessionHandoverPeerBindingFieldsRevalidatedDuringMaterialPreparation = [
	"nativeSessionId",
	"workspacePath",
	"sessionTransport",
	"settings",
	"ownership",
	"taskConversationMode",
] as const;
