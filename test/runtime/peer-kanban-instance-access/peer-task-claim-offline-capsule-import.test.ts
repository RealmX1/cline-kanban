import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type TRPCClient, TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import { CodexCrossInstanceConversationDivergedError } from "../../../src/codex-conversation-storage/codex-conversation-storage-cross-instance-transfer";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { peerTaskClaimMainSessionContinuationSchema } from "../../../src/core/peer-task-claim-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../../../src/core/task-peer-instance-ownership-transfer-execution-gate";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { recordRuntimePeerKanbanInstanceLiveObservation } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	mutatePeerTaskClaimRecord,
	readPeerTaskClaimRecord,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store";
import {
	createPeerTaskClaimService,
	type PeerTaskClaimServiceDependencies,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-service";
import { readTaskCanonicalPlanStoreIndex } from "../../../src/peer-kanban-instance-access/peer-task-native-conversation/peer-task-claude-plans-transfer";
import {
	createPeerTaskReleaseService,
	type PeerTaskReleaseService,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	updatePeerKanbanInstanceAccessLocalSettings,
} from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { exportTaskCapsuleV1 } from "../../../src/peer-kanban-instance-access/task-capsule/task-capsule-export-service";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import { loadWorkspaceContext, loadWorkspaceState, mutateWorkspaceState } from "../../../src/state/workspace-state";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";
import { runGit } from "../../../src/workspace/git-utils";
import {
	ensureTaskScratchDirectory,
	resolveTaskScratchDirectoryPath,
} from "../../../src/workspace/task-scratch-directory";
import { ensureTaskWorktreeIfDoesntExist, getTaskWorktreePath } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const LOCAL_PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const GRANT_ID = "grant-offline-capsule";

const openServices: Array<{ close: () => Promise<void> }> = [];
const resetObservedPeerIds: string[] = [];

afterEach(async () => {
	for (const service of openServices.splice(0).reverse()) await service.close();
	for (const peerId of resetObservedPeerIds.splice(0)) {
		recordRuntimePeerKanbanInstanceLiveObservation(peerId, null);
	}
	vi.unstubAllEnvs();
});

async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean, label: string): Promise<T> {
	const deadline = Date.now() + 20_000;
	let last: T | undefined;
	while (Date.now() < deadline) {
		last = await read();
		if (accept(last)) return last;
		await new Promise((resolveWait) => setTimeout(resolveWait, 25));
	}
	throw new Error(`等不到：${label}；最后一次读到 ${JSON.stringify(last)}`);
}

const unreachableError = () => new TRPCClientError("fetch failed");

async function setupOfflineCapsuleHarness(options?: {
	importNativeConversationArchive?: PeerTaskClaimServiceDependencies["importNativeConversationArchive"];
	listSourceLiveSessions?: () => RuntimeTaskSessionSummary[];
}) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const claudeConfigDir = join(fixture.fixtureRootDirectoryPath, "claude-config");
	vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);

	const sourceRepo = fixture.createNonBareRepository({
		repositoryDirectoryName: "offline-source",
		initialBranchName: "main",
	});
	await writeFile(join(sourceRepo.repositoryPath, "base.txt"), "base\n", "utf8");
	sourceRepo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });

	const targetRepo = fixture.createNonBareRepository({
		repositoryDirectoryName: "offline-target",
		initialBranchName: "main",
	});
	await writeFile(join(targetRepo.repositoryPath, "base.txt"), "base\n", "utf8");
	targetRepo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });

	await loadWorkspaceState(sourceRepo.repositoryPath);
	await loadWorkspaceState(targetRepo.repositoryPath);
	const sourceScope = {
		workspaceId: (await loadWorkspaceContext(sourceRepo.repositoryPath)).workspaceId,
		workspacePath: sourceRepo.repositoryPath,
	};
	const targetScope = {
		workspaceId: (await loadWorkspaceContext(targetRepo.repositoryPath)).workspaceId,
		workspacePath: targetRepo.repositoryPath,
	};

	const sourceIdentity = await readOrCreatePersistentKanbanInstanceIdentity();
	const sourceInstanceId = sourceIdentity.persistentKanbanInstanceId;
	resetObservedPeerIds.push(sourceInstanceId);

	await updatePeerKanbanInstanceAccessLocalSettings({ releasesTasksToPeerInstances: true });
	await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId: sourceInstanceId,
		displayName: "Source-M1",
		ingressBaseUrl: "http://127.0.0.1:9",
		grantId: GRANT_ID,
		accessToken: "t".repeat(43),
		addedAtEpochMs: 1,
	});

	const origin: PeerKanbanInstanceRequestOrigin = {
		originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
		originKanbanInstanceDisplayName: "Target-M2",
		peerKanbanInstanceAccessGrantId: GRANT_ID,
		actorAsResolvedByOriginKanbanInstance: null,
	};

	const release: PeerTaskReleaseService = createPeerTaskReleaseService({
		listTaskSessionSummariesLiveInRuntimeProcessMemory: () => options?.listSourceLiveSessions?.() ?? [],
		stopTaskConversationSession: async () => ({ error: null }),
		resolveWorkspacePathById: async (wsId) => (wsId === sourceScope.workspaceId ? sourceScope.workspacePath : null),
		broadcastRuntimeWorkspaceStateUpdated: () => undefined,
		warn: () => undefined,
		freezePollIntervalMs: 10,
	});
	openServices.push(release);

	let sourceOnline = false;
	const requireOnline = async <T>(fn: () => Promise<T>): Promise<T> => {
		if (!sourceOnline) throw unreachableError();
		return await fn();
	};

	const fakeClient = {
		taskPeerRelease: {
			preview: {
				query: (input: Parameters<PeerTaskReleaseService["preview"]>[1]) =>
					requireOnline(() => release.preview(sourceScope, input)),
			},
			getStatus: {
				query: (input: { claimIds: string[] }) =>
					requireOnline(() => release.getStatus(sourceScope, origin, input.claimIds)),
			},
			reconcileOfflineCapsuleTakeover: {
				mutate: (input: Parameters<PeerTaskReleaseService["reconcileOfflineCapsuleTakeover"]>[2]) =>
					requireOnline(() => release.reconcileOfflineCapsuleTakeover(sourceScope, origin, input)),
			},
			acknowledge: {
				mutate: (input: { claimId: string }) =>
					requireOnline(() => release.acknowledge(sourceScope, origin, input.claimId)),
			},
			syncClaimedTaskTerminalState: {
				mutate: (input: Parameters<PeerTaskReleaseService["syncClaimedTaskTerminalState"]>[2]) =>
					requireOnline(() => release.syncClaimedTaskTerminalState(sourceScope, origin, input)),
			},
		},
	};

	const claim = createPeerTaskClaimService({
		broadcastRuntimeWorkspaceStateUpdated: () => undefined,
		warn: () => undefined,
		pollIntervalMs: 20,
		heartbeatIntervalMs: 60_000,
		// 刻意给长退避，证明靠 peer reachable 事件唤醒（而非等轮询退避）
		copyReconciliationInitialDelayMs: 60_000,
		copyReconciliationMaximumDelayMs: 120_000,
		readLocalPersistentKanbanInstanceId: async () => LOCAL_PEER_INSTANCE_ID,
		...(options?.importNativeConversationArchive
			? { importNativeConversationArchive: options.importNativeConversationArchive }
			: {}),
		createPeerClient: () => fakeClient as unknown as TRPCClient<RuntimeAppRouter>,
	});
	openServices.push(claim);
	claim.startRecovery();

	return {
		fixture,
		claudeConfigDir,
		sourceRepo,
		targetRepo,
		sourceScope,
		targetScope,
		sourceInstanceId,
		release,
		claim,
		setSourceOnline: (online: boolean) => {
			sourceOnline = online;
		},
	};
}

async function seedSourceReviewTask(input: {
	sourceRepoPath: string;
	sourceWorkspaceId: string;
	claudeConfigDir: string;
	taskId: string;
	cardCreatedAt: number;
}) {
	const ensured = await ensureTaskWorktreeIfDoesntExist({
		cwd: input.sourceRepoPath,
		taskId: input.taskId,
		baseRef: "main",
		worktreeMode: "branch",
	});
	if (!ensured.ok) throw new Error(ensured.error);
	const worktreePath = ensured.path;
	await writeFile(join(worktreePath, "feature.ts"), "export const v = 42;\n", "utf8");
	expect((await runGit(worktreePath, ["add", "feature.ts"])).ok).toBe(true);
	await writeFile(join(worktreePath, "wip.txt"), "unsaved-wip\n", "utf8");

	const nativeSessionId = randomUUID();
	const planSubdir = join(input.claudeConfigDir, "plans", "wave2a-plans");
	await mkdir(planSubdir, { recursive: true });
	const planPath = join(planSubdir, `${input.taskId}-plan.md`);
	await writeFile(planPath, "# Review Plan\n", "utf8");

	const projectDir = join(
		input.claudeConfigDir,
		"projects",
		encodeClaudeProjectDirectoryName(await realpath(worktreePath)),
	);
	await mkdir(projectDir, { recursive: true });
	const transcriptPath = join(projectDir, `${nativeSessionId}.jsonl`);
	await writeFile(
		transcriptPath,
		`${JSON.stringify({ type: "assistant", sessionId: nativeSessionId, message: { role: "assistant", content: `Plan: \`${planPath}\`` } })}\n`,
		"utf8",
	);

	const scratchDir = await ensureTaskScratchDirectory({ workspaceId: input.sourceWorkspaceId, taskId: input.taskId });
	await writeFile(join(scratchDir, "artifact.txt"), "scratch-payload", "utf8");
	await writeFile(join(scratchDir, ".env"), "TOP_SECRET=1", "utf8");

	const card: RuntimeBoardCard = {
		id: input.taskId,
		title: `Review 断连任务 ${input.taskId}`,
		prompt: "断连冷导入原始 Prompt",
		startInPlanMode: false,
		baseRef: "main",
		worktreeMode: "branch",
		agentId: "claude",
		createdAt: input.cardCreatedAt,
		updatedAt: input.cardCreatedAt + 5_000,
	};
	const summary: RuntimeTaskSessionSummary = {
		taskId: input.taskId,
		state: "awaiting_review",
		mode: null,
		agentId: "claude",
		workspacePath: worktreePath,
		pid: null,
		startedAt: input.cardCreatedAt + 1_000,
		updatedAt: input.cardCreatedAt + 6_000,
		lastOutputAt: input.cardCreatedAt + 4_000,
		reviewReason: "exit",
		exitCode: 0,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "exited",
		userTurnKind: "review",
		lastEffectiveAgentConversationActivityObservation: {
			observedAtMs: input.cardCreatedAt + 4_000,
			evidenceKind: "persisted_agent_transcript",
			activityKind: "agent_output",
			eventId: "ev-review-1",
			nativeSessionId,
		},
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: input.cardCreatedAt + 4_500,
			signalConfidence: "structured_user_turn",
			turnSequence: 3,
		},
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "claude",
			nativeSessionId,
			transcriptPath,
			observedAt: input.cardCreatedAt + 4_500,
		},
	};
	await mutateWorkspaceState(
		input.sourceRepoPath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_review_card", "test"),
		(state) => ({
			board: {
				...state.board,
				columns: state.board.columns.map((col) =>
					col.id === "review" ? { ...col, cards: [card, ...col.cards] } : col,
				),
			},
			sessions: { ...state.sessions, [input.taskId]: summary },
			value: undefined,
		}),
	);
	return { card, summary, worktreePath, nativeSessionId };
}

describe("peerTaskClaim.importOfflineCapsule 断连高保真冷导入与源机重连合龙", { timeout: 60_000 }, () => {
	it("策略 A：源机彻底离线时直还原 review Stage、时间戳、Plan/Scratch、强制续接守卫且零自动启动，重连未改源机立即合龙 released", async () => {
		const env = await setupOfflineCapsuleHarness();
		const cardCreatedAt = 1_796_100_000_000;
		await seedSourceReviewTask({
			sourceRepoPath: env.sourceScope.workspacePath,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			claudeConfigDir: env.claudeConfigDir,
			taskId: "off01",
			cardCreatedAt,
		});

		// 导出单文件 Task Capsule v1
		const capsulePath = join(env.fixture.fixtureRootDirectoryPath, "off01.ktc");
		const exported = await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId: "off01",
			outputPath: capsulePath,
			carrierFormat: "archive",
		});

		// 源机保持彻底断连，在目标仓 B 上冷导入
		env.setSourceOnline(false);
		const imported = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				expectedManifestSha256: exported.manifestSha256,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);

		expect(imported.reusedExistingImport).toBe(false);
		expect(imported.restoredBoardColumnId).toBe("review");
		expect(imported.mainSessionContinuation).toBe("native_resume");
		expect(peerTaskClaimMainSessionContinuationSchema.safeParse(imported.mainSessionContinuation).success).toBe(true);
		expect(imported.record.capsuleTimestampsSnapshot?.originalTaskCreatedAtEpochMs).toBe(cardCreatedAt);

		// 验证目标板：直接落入 review（非 backlog），立即可手动执行（策略 A），不自动启动且带续接守卫
		const targetState = await loadWorkspaceState(env.targetScope.workspacePath);
		const reviewCol = targetState.board.columns.find((col) => col.id === "review");
		const importedCard = reviewCol?.cards.find((c) => c.id === imported.targetTaskId);
		expect(importedCard).toBeDefined();
		expect(importedCard?.taskPeerInstanceOwnershipTransfer?.role).toBe(
			"copied_from_peer_instance_without_release_evidence",
		);
		if (
			importedCard?.taskPeerInstanceOwnershipTransfer?.role === "copied_from_peer_instance_without_release_evidence"
		) {
			expect(importedCard.taskPeerInstanceOwnershipTransfer.sourceReconciliation?.state).toBe("watching");
		}
		expect(resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(importedCard!)).toBeNull();

		const importedSummary = targetState.sessions[imported.targetTaskId];
		expect(importedSummary).toBeDefined();
		expect(importedSummary?.pid).toBeNull();
		expect(importedSummary?.liveness).toBe("none");
		expect(importedSummary?.turnOwner).toBeNull();
		expect(importedSummary?.userTurnKind).toBeNull();
		expect(importedSummary?.restorationContinuationGuardState).toBe(
			"restored_agent_conversation_waiting_for_explicit_user_input",
		);
		expect(importedSummary?.lastEffectiveAgentConversationActivityObservation?.observedAtMs).toBe(
			cardCreatedAt + 4_000,
		);
		expect(importedSummary?.lastAgentConversationUserHandoffObservation?.observedAtMs).toBe(cardCreatedAt + 4_500);

		// 验证工作树脏改动、Canonical Plan、受管 Scratch（且 .env 未泄露）均已完整落地
		const targetWorktree = getTaskWorktreePath(env.targetScope.workspacePath, imported.targetTaskId);
		expect(await readFile(join(targetWorktree, "feature.ts"), "utf8")).toContain("export const v = 42;");
		expect(await readFile(join(targetWorktree, "wip.txt"), "utf8")).toContain("unsaved-wip");
		const planIndex = await readTaskCanonicalPlanStoreIndex({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
			taskIncarnationCreatedAtEpochMs: imported.targetTaskIncarnationCreatedAtEpochMs,
		});
		expect(planIndex.length).toBeGreaterThan(0);
		expect(planIndex[0]?.claudePlansRelativePath).toContain("wave2a-plans/");

		const targetScratch = resolveTaskScratchDirectoryPath({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
		});
		expect(await readFile(join(targetScratch, "artifact.txt"), "utf8")).toBe("scratch-payload");
		expect(existsSync(join(targetScratch, ".env"))).toBe(false);

		// 幂等重复导入必须直接复用
		const repeated = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);
		expect(repeated.reusedExistingImport).toBe(true);
		expect(repeated.claimId).toBe(imported.claimId);

		// 源机 A 恢复联网并触发 reachable 观察事件：立即唤醒离线对账并自动合龙 released
		env.setSourceOnline(true);
		recordRuntimePeerKanbanInstanceLiveObservation(env.sourceInstanceId, {
			reachabilityStatus: "reachable",
			reachabilityFailureReasonCode: null,
			reachabilityMessage: null,
			lastSuccessfulReadAtEpochMs: Date.now(),
			activeEndpointId: "ep-1",
			activeEndpointBaseUrl: "http://127.0.0.1:9",
			activeStateTransport: "state_stream_ws",
			grantedPermissionLevel: "operate",
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			peerProtocolVersionCompatible: true,
			lastObservedRoundTripLatencyMs: 5,
		});

		const upgradedTargetCard = await waitFor(
			async () => {
				const st = await loadWorkspaceState(env.targetScope.workspacePath);
				return st.board.columns.flatMap((c) => c.cards).find((c) => c.id === imported.targetTaskId);
			},
			(c) => c?.taskPeerInstanceOwnershipTransfer?.role === "claimed_from_peer_instance",
			"B 卡经离线重连合龙升级为 claimed_from_peer_instance",
		);
		expect(upgradedTargetCard?.taskPeerInstanceOwnershipTransfer?.role).toBe("claimed_from_peer_instance");

		const sourceStateAfter = await loadWorkspaceState(env.sourceScope.workspacePath);
		const sourceCardAfter = sourceStateAfter.board.columns.flatMap((c) => c.cards).find((c) => c.id === "off01");
		expect(sourceCardAfter?.taskPeerInstanceOwnershipTransfer?.role).toBe("releasing_to_peer_instance");
		if (sourceCardAfter?.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance") {
			expect(sourceCardAfter.taskPeerInstanceOwnershipTransfer.phase).toBe("released");
			expect(sourceCardAfter.taskPeerInstanceOwnershipTransfer.claimedTaskOnPeerInstance?.taskId).toBe(
				imported.targetTaskId,
			);
		}
	});

	it("源机在断连期间发生改动：重连合龙必须拒绝强行围栏原卡，并把目标卡显式标为 sourceReconciliation=diverged", async () => {
		const env = await setupOfflineCapsuleHarness();
		const seeded = await seedSourceReviewTask({
			sourceRepoPath: env.sourceScope.workspacePath,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			claudeConfigDir: env.claudeConfigDir,
			taskId: "off02",
			cardCreatedAt: 1_796_200_000_000,
		});

		const capsulePath = join(env.fixture.fixtureRootDirectoryPath, "off02-dir");
		await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId: "off02",
			outputPath: capsulePath,
			carrierFormat: "directory",
		});

		env.setSourceOnline(false);
		const imported = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);

		// 模拟源机在离线期间继续改动工作树
		await writeFile(join(seeded.worktreePath, "source-only-edit.txt"), "diverged on source\n", "utf8");

		env.setSourceOnline(true);
		recordRuntimePeerKanbanInstanceLiveObservation(env.sourceInstanceId, {
			reachabilityStatus: "reachable",
			reachabilityFailureReasonCode: null,
			reachabilityMessage: null,
			lastSuccessfulReadAtEpochMs: Date.now(),
			activeEndpointId: "ep-1",
			activeEndpointBaseUrl: "http://127.0.0.1:9",
			activeStateTransport: "state_stream_ws",
			grantedPermissionLevel: "operate",
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			peerProtocolVersionCompatible: true,
			lastObservedRoundTripLatencyMs: 5,
		});

		const divergedTargetCard = await waitFor(
			async () => {
				const st = await loadWorkspaceState(env.targetScope.workspacePath);
				return st.board.columns.flatMap((c) => c.cards).find((c) => c.id === imported.targetTaskId);
			},
			(c) =>
				c?.taskPeerInstanceOwnershipTransfer?.role === "copied_from_peer_instance_without_release_evidence" &&
				c.taskPeerInstanceOwnershipTransfer.sourceReconciliation?.state === "diverged",
			"B 卡被标记为 sourceReconciliation=diverged",
		);
		expect(divergedTargetCard).toBeDefined();

		// 原卡必须保持完好、无围栏
		const sourceStateAfter = await loadWorkspaceState(env.sourceScope.workspacePath);
		const sourceCardAfter = sourceStateAfter.board.columns.flatMap((c) => c.cards).find((c) => c.id === "off02");
		expect(sourceCardAfter?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
	});

	it("冷导入遇到本机原生对话分叉：保持 v1 三枚举契约不破，挂上 mainSessionNativeConversationDivergence 并触发执行围栏", async () => {
		const divergedNativeId = randomUUID();
		const env = await setupOfflineCapsuleHarness({
			importNativeConversationArchive: async () => {
				throw new CodexCrossInstanceConversationDivergedError("本机已有同 UUID 分叉会话", [
					{
						nativeSessionId: divergedNativeId,
						reason: "target_transcript_bytes_diverged",
						detail: "本地 rollout 与胶囊不一致",
					},
				]);
			},
		});
		await seedSourceReviewTask({
			sourceRepoPath: env.sourceScope.workspacePath,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			claudeConfigDir: env.claudeConfigDir,
			taskId: "off03",
			cardCreatedAt: 1_796_300_000_000,
		});

		const capsulePath = join(env.fixture.fixtureRootDirectoryPath, "off03.ktc");
		await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId: "off03",
			outputPath: capsulePath,
			carrierFormat: "archive",
		});

		const imported = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: false,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);

		expect(imported.mainSessionContinuation).toBeNull();
		expect(imported.nativeConversationDivergences).toHaveLength(1);
		expect(imported.nativeConversationDivergences[0]?.isMainSession).toBe(true);

		const targetState = await loadWorkspaceState(env.targetScope.workspacePath);
		const importedCard = targetState.board.columns
			.flatMap((c) => c.cards)
			.find((c) => c.id === imported.targetTaskId);
		expect(importedCard).toBeDefined();
		const transfer = importedCard?.taskPeerInstanceOwnershipTransfer;
		expect(transfer?.role).toBe("copied_from_peer_instance_without_release_evidence");
		if (transfer?.role === "copied_from_peer_instance_without_release_evidence") {
			expect(transfer.mainSessionContinuation).toBeUndefined();
			expect(transfer.mainSessionNativeConversationDivergence).toBeDefined();
		}
		expect(resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(importedCard!)?.reasonCode).toBe(
			"task_main_session_native_conversation_diverged",
		);
	});

	it("RVF F01/F02/F03/F09 回归：活 user 会话与 Plan 修改均拦截合龙、同 claimId 换胶囊拒绝、origin 不匹配拒绝、崩溃重启安全回滚", async () => {
		let liveSourceSessions: RuntimeTaskSessionSummary[] = [];
		const env = await setupOfflineCapsuleHarness({
			listSourceLiveSessions: () => liveSourceSessions,
		});

		// 给源仓与目标仓配置不同的夹具本地 bare origin URL 以验证 F09a 跨仓库拦截
		const bareOriginAlpha = env.fixture.createBareRepository({ repositoryDirectoryName: "origin-alpha" });
		const bareOriginBeta = env.fixture.createBareRepository({ repositoryDirectoryName: "origin-beta" });
		expect(
			(
				await runGit(env.sourceScope.workspacePath, [
					"remote",
					"add",
					"origin",
					pathToFileURL(bareOriginAlpha.repositoryPath).href,
				])
			).ok,
		).toBe(true);
		expect(
			(
				await runGit(env.targetScope.workspacePath, [
					"remote",
					"add",
					"origin",
					pathToFileURL(bareOriginBeta.repositoryPath).href,
				])
			).ok,
		).toBe(true);

		await seedSourceReviewTask({
			sourceRepoPath: env.sourceScope.workspacePath,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			claudeConfigDir: env.claudeConfigDir,
			taskId: "rvf01",
			cardCreatedAt: 1_796_310_000_000,
		});
		await seedSourceReviewTask({
			sourceRepoPath: env.sourceScope.workspacePath,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			claudeConfigDir: env.claudeConfigDir,
			taskId: "rvf02",
			cardCreatedAt: 1_796_320_000_000,
		});

		const cap1 = join(env.fixture.fixtureRootDirectoryPath, "rvf01.ktc");
		const cap2 = join(env.fixture.fixtureRootDirectoryPath, "rvf02.ktc");
		await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId: "rvf01",
			outputPath: cap1,
			carrierFormat: "archive",
		});
		await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId: "rvf02",
			outputPath: cap2,
			carrierFormat: "archive",
		});

		// F09a：不同 origin 默认拒绝，显式 allowDifferentTargetRepository=true 才放行
		await expect(
			env.claim.importOfflineCapsule(
				{
					capsulePath: cap1,
					targetWorkspaceId: env.targetScope.workspaceId,
					keepSourceAgentPermissionMode: false,
					enableSourceReconciliation: false,
				},
				{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
			),
		).rejects.toThrow(/origin.*不匹配/);

		// F03：并发导入同一胶囊（带同一 claimId）只建一张卡，且复用同一 claimId 导入另一份胶囊必须拒绝
		const sharedClaimId = randomUUID();
		const [firstImport, concurrentImport] = await Promise.all([
			env.claim.importOfflineCapsule(
				{
					capsulePath: cap1,
					claimId: sharedClaimId,
					targetWorkspaceId: env.targetScope.workspaceId,
					keepSourceAgentPermissionMode: false,
					enableSourceReconciliation: true,
					allowDifferentTargetRepository: true,
				},
				{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
			),
			env.claim.importOfflineCapsule(
				{
					capsulePath: cap1,
					claimId: sharedClaimId,
					targetWorkspaceId: env.targetScope.workspaceId,
					keepSourceAgentPermissionMode: false,
					enableSourceReconciliation: true,
					allowDifferentTargetRepository: true,
				},
				{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
			),
		]);
		expect(firstImport.targetTaskId).toBe(concurrentImport.targetTaskId);
		expect(concurrentImport.reusedExistingImport).toBe(true);

		await expect(
			env.claim.importOfflineCapsule(
				{
					capsulePath: cap2,
					claimId: sharedClaimId,
					targetWorkspaceId: env.targetScope.workspaceId,
					keepSourceAgentPermissionMode: false,
					enableSourceReconciliation: false,
					allowDifferentTargetRepository: true,
				},
				{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
			),
		).rejects.toThrow(/已被另一份胶囊或另一个目标项目占用/);

		// F01a：源机存在 liveness="live" 的 user 回合会话时，合龙必须返回 diverged(source_session_active) 且不围栏源卡
		liveSourceSessions = [
			{
				taskId: "rvf01",
				state: "awaiting_review",
				mode: null,
				agentId: "claude",
				workspacePath: getTaskWorktreePath(env.sourceScope.workspacePath, "rvf01"),
				pid: 999999,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "review",
			},
		];
		const liveCheck = await env.release.reconcileOfflineCapsuleTakeover(
			env.sourceScope,
			{
				originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
				originKanbanInstanceDisplayName: "Target-M2",
				peerKanbanInstanceAccessGrantId: GRANT_ID,
				actorAsResolvedByOriginKanbanInstance: null,
			},
			{
				claimId: firstImport.claimId,
				capsuleId: firstImport.capsuleId,
				sourceTask: firstImport.record.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: env.targetScope.workspaceId,
					taskId: firstImport.targetTaskId,
					taskIncarnationCreatedAtEpochMs: firstImport.targetTaskIncarnationCreatedAtEpochMs,
				},
				expectedSourceBoardColumnId: "review",
				expectedSourceCardUpdatedAtEpochMs:
					firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceCardUpdatedAtEpochMs,
				expectedSourceGitTrees: firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceGitTrees,
				expectedSourceSideStoreFingerprints:
					firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceSideStoreFingerprints,
			},
		);
		expect(liveCheck.outcome).toBe("diverged");
		expect(liveCheck.divergenceReason).toBe("source_session_active");

		// F01c：活会话退出后，仅编辑源机 ~/.claude/plans 下计划文件（不改卡片/工作树/scratch），合龙仍必须判定 diverged
		liveSourceSessions = [];
		const planFile = join(env.claudeConfigDir, "plans", "wave2a-plans", "rvf01-plan.md");
		await writeFile(planFile, "# Review Plan\n源机离线期间补充的新章节！\n", "utf8");
		const planEditCheck = await env.release.reconcileOfflineCapsuleTakeover(
			env.sourceScope,
			{
				originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
				originKanbanInstanceDisplayName: "Target-M2",
				peerKanbanInstanceAccessGrantId: GRANT_ID,
				actorAsResolvedByOriginKanbanInstance: null,
			},
			{
				claimId: firstImport.claimId,
				capsuleId: firstImport.capsuleId,
				sourceTask: firstImport.record.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: env.targetScope.workspaceId,
					taskId: firstImport.targetTaskId,
					taskIncarnationCreatedAtEpochMs: firstImport.targetTaskIncarnationCreatedAtEpochMs,
				},
				expectedSourceBoardColumnId: "review",
				expectedSourceCardUpdatedAtEpochMs:
					firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceCardUpdatedAtEpochMs,
				expectedSourceGitTrees: firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceGitTrees,
				expectedSourceSideStoreFingerprints:
					firstImport.record.offlineCapsuleReconciliationContext!.expectedSourceSideStoreFingerprints,
			},
		);
		expect(planEditCheck.outcome).toBe("diverged");
		expect(planEditCheck.divergenceReason).toBe("source_plans_changed_since_capsule");

		// F02：模拟冷导入落到 materialized 后进程崩溃，recoverPending() 必须自动安全回滚（不发在线 commit）并清理孤立会话与暂存区
		const crashedClaimId = randomUUID();
		const crashedScratchDir = await ensureTaskScratchDirectory({
			workspaceId: env.targetScope.workspaceId,
			taskId: "crsh1",
		});
		await writeFile(join(crashedScratchDir, "orphan.txt"), "must-clean", "utf8");
		await mutateWorkspaceState(
			env.targetScope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_crashed_offline", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review"
							? {
									...col,
									cards: [
										{
											id: "crsh1",
											title: "崩溃半成品卡",
											prompt: "p",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 4_000,
											updatedAt: 4_000,
											taskPeerInstanceOwnershipTransfer: {
												role: "claimed_from_peer_instance",
												claimId: crashedClaimId,
												sourcePeerInstance: {
													persistentKanbanInstanceId: env.sourceInstanceId,
													displayName: "Source-M1",
												},
												sourceTask: {
													workspaceId: env.sourceScope.workspaceId,
													taskId: "crsh1",
													taskIncarnationCreatedAtEpochMs: 1,
												},
												claimInitiator: { initiatorKind: "unidentified_local_client" },
												phase: "awaiting_source_release",
												claimedAtEpochMs: 4_000,
												lastChangedAtEpochMs: 4_000,
											},
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				sessions: {
					...state.sessions,
					crsh1: {
						taskId: "crsh1",
						state: "idle",
						mode: null,
						agentId: "claude",
						workspacePath: null,
						pid: null,
						startedAt: null,
						updatedAt: 4_000,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
					},
				},
				value: undefined,
			}),
		);
		await mutatePeerTaskClaimRecord(crashedClaimId, () => ({
			next: {
				...firstImport.record,
				claimId: crashedClaimId,
				reservedTargetTaskId: "crsh1",
				targetTaskIncarnationCreatedAtEpochMs: 4_000,
				phase: "materialized",
				outcome: null,
				copyReconciliation: null,
			},
			result: undefined,
		}));
		env.setSourceOnline(false);
		await env.claim.recoverPending();
		const rolledBack = await waitFor(
			() => readPeerTaskClaimRecord(crashedClaimId),
			(r) => r?.phase === "discarded",
			"崩溃未收口的离线冷导入经 recoverPending 自动安全回滚为 discarded",
		);
		expect(rolledBack?.phase).toBe("discarded");
		const afterRollbackState = await loadWorkspaceState(env.targetScope.workspacePath);
		expect(afterRollbackState.board.columns.flatMap((c) => c.cards).some((c) => c.id === "crsh1")).toBe(false);
		expect(afterRollbackState.sessions.crsh1).toBeUndefined();
		expect(existsSync(crashedScratchDir)).toBe(false);
	});

	it("RVF 复审 FR3/FR4：解围栏后崩溃重试不建双卡且自愈收口；含内联 Plan 的未改动源卡重连正常合龙为 released", async () => {
		const env = await setupOfflineCapsuleHarness();

		// 1. 导出含内联 Plan 回退正文（源磁盘上无 Canonical/Claude Plan 文件）的胶囊
		const taskId = "fr34a";
		const wtRes = await ensureTaskWorktreeIfDoesntExist({
			cwd: env.sourceScope.workspacePath,
			taskId,
			baseRef: "main",
			worktreeMode: "branch",
		});
		if (!wtRes.ok) throw new Error(wtRes.error);
		const wtPath = wtRes.path;
		await writeFile(join(wtPath, "plan-work.ts"), "export const fr34 = 1;\n", "utf8");
		await mutateWorkspaceState(
			env.sourceScope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_fr34", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "review"
							? {
									...col,
									cards: [
										{
											id: taskId,
											title: "内联 Plan 与解围栏崩溃回归卡",
											prompt: "实施 FR3/FR4 验证",
											startInPlanMode: false,
											baseRef: "main",
											worktreeMode: "branch",
											createdAt: 1_796_500_000_000,
											updatedAt: 1_796_500_000_500,
										},
										...col.cards,
									],
								}
							: col,
					),
				},
				value: undefined,
				sessions: {
					...state.sessions,
					[taskId]: {
						taskId,
						state: "idle",
						mode: null,
						agentId: "claude",
						workspacePath: wtPath,
						pid: null,
						startedAt: 1_796_500_000_000,
						updatedAt: 1_796_500_000_500,
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						turnOwner: null,
						liveness: "none",
						userTurnKind: null,
					},
				},
			}),
		);

		const capsulePath = join(env.fixture.fixtureRootDirectoryPath, "fr34-capsule");
		const exportedFr34 = await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId,
			outputPath: capsulePath,
			collectTaskMainSessionHandoverMaterial: async () => ({
				taskTitle: "内联 Plan 与解围栏崩溃回归卡",
				taskPrompt: "实施 FR3/FR4 验证",
				sourceTaskConversationSessionId: taskId,
				sourceAgentId: "claude",
				sourceNativeConversationSessionId: null,
				workspacePath: wtPath,
				currentWorkPhaseGoal: "阶段目标",
				planReferences: [],
				embeddedPlanReferences: [
					{
						text: "# 仅内联计划正文\n- 步骤 A\n- 步骤 B",
						sourceReference: "inline-plan-test",
						approvalStatus: "unconfirmed",
					},
				],
				transcriptReferences: [],
				lastAgentMessage: null,
				workspaceGitStatus: null,
				workspaceHeadCommit: null,
				missingMaterialDescriptions: [],
				userContextNotes: "",
			}),
		});
		// 确认导出胶囊确实携带了内联 Plan 归档 blob
		expect(exportedFr34.manifest.blobs.some((b) => b.label === "task_plans_and_claude_plans")).toBe(true);

		// 2. 离线导入
		env.setSourceOnline(false);
		const claimId = randomUUID();
		const testInitiator = {
			claimInitiator: { initiatorKind: "unidentified_local_client" as const },
			ledgerActorEnvelope: null,
		};
		const imported = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				claimId,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			testInitiator,
		);
		expect(imported.reusedExistingImport).toBe(false);

		// 3. FR3：模拟写完目标卡 copied_from_peer_instance_without_release_evidence 后、写完 claim record 前崩溃（将记录退回 materialized）
		await mutatePeerTaskClaimRecord(claimId, (current) => ({
			next: current
				? {
						...current,
						phase: "materialized",
						outcome: null,
						copyReconciliation: null,
					}
				: null,
			result: undefined,
		}));

		// recoverPending 必须检测到目标卡已是 copied_from_peer_instance_without_release_evidence，将其自愈晋升而非标为 discarded
		await env.claim.recoverPending();
		const healedRecord = await waitFor(
			() => readPeerTaskClaimRecord(claimId),
			(r) => r?.phase === "copied_as_independent_task",
			"解围栏后崩溃的冷导入记录自愈晋升为 copied_as_independent_task",
		);
		expect(healedRecord?.phase).toBe("copied_as_independent_task");

		// 使用同 claimId 或不带 claimId 重试冷导入，均必须复用已有卡且看板上仅有 1 张卡
		const retrySameClaim = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				claimId,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			testInitiator,
		);
		expect(retrySameClaim.reusedExistingImport).toBe(true);
		expect(retrySameClaim.targetTaskId).toBe(imported.targetTaskId);

		const retryByCapsule = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			testInitiator,
		);
		expect(retryByCapsule.reusedExistingImport).toBe(true);
		expect(retryByCapsule.targetTaskId).toBe(imported.targetTaskId);

		const targetStateAfterRetries = await loadWorkspaceState(env.targetScope.workspacePath);
		const matchingCards = targetStateAfterRetries.board.columns
			.flatMap((col) => col.cards)
			.filter((card) => card.title === "内联 Plan 与解围栏崩溃回归卡");
		expect(matchingCards).toHaveLength(1);

		// 4. FR4：未改动的源卡重连合龙，必须正常合龙为 released，绝不能因内联 Plan 误报 source_plans_changed_since_capsule
		const ctx = imported.record.offlineCapsuleReconciliationContext;
		expect(ctx).not.toBeNull();
		const reconcileRes = await env.release.reconcileOfflineCapsuleTakeover(
			env.sourceScope,
			{
				originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
				originKanbanInstanceDisplayName: "Target-M2",
				peerKanbanInstanceAccessGrantId: GRANT_ID,
				actorAsResolvedByOriginKanbanInstance: null,
			},
			{
				claimId: imported.claimId,
				capsuleId: imported.capsuleId,
				sourceTask: imported.record.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: env.targetScope.workspaceId,
					taskId: imported.targetTaskId,
					taskIncarnationCreatedAtEpochMs: imported.targetTaskIncarnationCreatedAtEpochMs,
				},
				expectedSourceBoardColumnId: ctx!.expectedSourceBoardColumnId,
				expectedSourceCardUpdatedAtEpochMs: ctx!.expectedSourceCardUpdatedAtEpochMs,
				expectedSourceGitTrees: ctx!.expectedSourceGitTrees,
				expectedSourceSideStoreFingerprints: ctx!.expectedSourceSideStoreFingerprints,
			},
		);
		expect(reconcileRes.outcome).toBe("released");
	});
});
