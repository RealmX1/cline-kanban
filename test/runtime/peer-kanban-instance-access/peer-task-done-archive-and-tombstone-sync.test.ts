import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { join } from "node:path";
import { type TRPCClient, TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { collectInProgressTaskDetailsFromBoardUsingTaskSessionFacts } from "../../../src/core/in-progress-task-detail-projection";
import { resolveTaskCardMovedOutTerminalState } from "../../../src/core/peer-task-claim-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { recordRuntimePeerKanbanInstanceLiveObservation } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	mutatePeerTaskClaimRecord,
	readPeerTaskClaimRecord,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store";
import { createPeerTaskClaimService } from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-service";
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
import {
	readTaskClosureHistory,
	writeTaskClosureHistoryRecord,
} from "../../../src/task-closure/task-closure-operation-store";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";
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
const GRANT_ID = "grant-done-tombstone";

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

async function setupDoneAndTombstoneHarness() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(fixture.fixtureRootDirectoryPath, "ledger"));
	const claudeConfigDir = join(fixture.fixtureRootDirectoryPath, "claude-config");
	vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);

	const sourceRepo = fixture.createNonBareRepository({
		repositoryDirectoryName: "tombstone-source",
		initialBranchName: "main",
	});
	await writeFile(join(sourceRepo.repositoryPath, "init.txt"), "init\n", "utf8");
	sourceRepo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });

	const targetRepo = fixture.createNonBareRepository({
		repositoryDirectoryName: "tombstone-target",
		initialBranchName: "main",
	});
	await writeFile(join(targetRepo.repositoryPath, "init.txt"), "init\n", "utf8");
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
		listTaskSessionSummariesLiveInRuntimeProcessMemory: () => [],
		stopTaskConversationSession: async () => ({ error: null }),
		resolveWorkspacePathById: async (wsId) => (wsId === sourceScope.workspaceId ? sourceScope.workspacePath : null),
		broadcastRuntimeWorkspaceStateUpdated: () => undefined,
		warn: () => undefined,
		freezePollIntervalMs: 10,
	});
	openServices.push(release);

	let syncOnline = true;
	let terminalSyncInterceptor:
		| ((
				input: Parameters<PeerTaskReleaseService["syncClaimedTaskTerminalState"]>[2],
				proceed: () => ReturnType<PeerTaskReleaseService["syncClaimedTaskTerminalState"]>,
		  ) => ReturnType<PeerTaskReleaseService["syncClaimedTaskTerminalState"]>)
		| null = null;
	const fakeClient = {
		taskPeerRelease: {
			preview: {
				query: (input: Parameters<PeerTaskReleaseService["preview"]>[1]) => release.preview(sourceScope, input),
			},
			request: {
				mutate: (input: Parameters<PeerTaskReleaseService["request"]>[2]) =>
					release.request(sourceScope, origin, input),
			},
			getStatus: {
				query: (input: { claimIds: string[] }) => release.getStatus(sourceScope, origin, input.claimIds),
			},
			readMaterialBlob: {
				query: (input: Parameters<PeerTaskReleaseService["readMaterialBlob"]>[2]) =>
					release.readMaterialBlob(sourceScope, origin, input),
			},
			commit: {
				mutate: (input: Parameters<PeerTaskReleaseService["commit"]>[2]) =>
					release.commit(sourceScope, origin, input),
			},
			cancel: {
				mutate: (input: { claimId: string }) =>
					release.cancelFromClaimingInstance(sourceScope, origin, input.claimId),
			},
			acknowledge: {
				mutate: (input: { claimId: string }) => release.acknowledge(sourceScope, origin, input.claimId),
			},
			syncClaimedTaskTerminalState: {
				mutate: async (input: Parameters<PeerTaskReleaseService["syncClaimedTaskTerminalState"]>[2]) => {
					const proceed = async () => {
						if (!syncOnline) throw unreachableError();
						return await release.syncClaimedTaskTerminalState(sourceScope, origin, input);
					};
					if (terminalSyncInterceptor) {
						return await terminalSyncInterceptor(input, proceed);
					}
					return await proceed();
				},
			},
		},
	};

	const claim = createPeerTaskClaimService({
		broadcastRuntimeWorkspaceStateUpdated: () => undefined,
		warn: () => undefined,
		pollIntervalMs: 20,
		heartbeatIntervalMs: 60_000,
		readLocalPersistentKanbanInstanceId: async () => LOCAL_PEER_INSTANCE_ID,
		createPeerClient: () => fakeClient as unknown as TRPCClient<RuntimeAppRouter>,
	});
	openServices.push(claim);
	claim.startRecovery();

	return {
		fixture,
		claudeConfigDir,
		sourceScope,
		targetScope,
		sourceInstanceId,
		release,
		claim,
		setSyncOnline: (online: boolean) => {
			syncOnline = online;
		},
		setTerminalSyncInterceptor: (interceptor: typeof terminalSyncInterceptor) => {
			terminalSyncInterceptor = interceptor;
		},
	};
}

// 含真实 Git 工作树创建与 5 次串联 waitFor（每次 20s，合计 100s），外层预算须闭合覆盖全部内部等待与 Git/清理耗时。
describe("Done 只读归档与 B→A 墓碑终态同步（消除 Review 幽灵卡）", { timeout: 120_000 }, () => {
	it("Done 只读归档无工作树、不依赖 baseRef、脱敏 archiveDirectory，且 Claude 无工作树只读导入无 ENOENT", async () => {
		const env = await setupDoneAndTombstoneHarness();
		const taskId = "don01";
		const createdAt = 1_796_400_000_000;
		const nativeSessionId = randomUUID();

		// 故意把转录放在独立目录、工作树完全不存在（模拟已结案并清理工作树的 Done 卡），并在转录里引用 ~/.claude/plans 文件验证 F15a
		const donePlanDir = join(env.claudeConfigDir, "plans", "done-plans");
		await mkdir(donePlanDir, { recursive: true });
		const donePlanPath = join(donePlanDir, "don01-plan.md");
		await writeFile(donePlanPath, "# Done Card Plan\n无工作树也应提取。\n", "utf8");
		const externalTranscriptDir = join(env.claudeConfigDir, "projects", "-archived-deleted-worktree");
		await mkdir(externalTranscriptDir, { recursive: true });
		const transcriptPath = join(externalTranscriptDir, `${nativeSessionId}.jsonl`);
		await writeFile(
			transcriptPath,
			`${JSON.stringify({ type: "assistant", sessionId: nativeSessionId, message: { role: "assistant", content: `Done archive final report (plan: \`${donePlanPath}\`)` } })}\n`,
			"utf8",
		);

		const scratchDir = await ensureTaskScratchDirectory({ workspaceId: env.sourceScope.workspaceId, taskId });
		await writeFile(join(scratchDir, "closure-note.md"), "final verification passed", "utf8");

		const doneCard: RuntimeBoardCard = {
			id: taskId,
			title: "已结案只读归档任务",
			prompt: "验证 Done 只读归档",
			startInPlanMode: false,
			// 目标仓库不存在该分支：Done 只读归档必须不要求目标仓库有此 baseRef
			baseRef: "deleted-feature-branch-only-on-source",
			agentId: "claude",
			createdAt,
			updatedAt: createdAt + 10_000,
			taskClosureSummary: {
				closureRequestId: randomUUID(),
				taskIdentity: {
					workspaceId: env.sourceScope.workspaceId,
					taskId,
					taskIncarnationCreatedAtEpochMs: createdAt,
				},
				details: {
					outcome: "delivery_accepted",
					reason: "已合并上线",
					evidence: ["PR #42"],
					acceptedDeliverables: [{ description: "Done archive", evidence: ["test pass"] }],
				},
				recordedAtEpochMs: createdAt + 9_000,
				actor: { actorKind: "user" },
				eventKind: "closed",
				previousClosureRequestId: null,
				isCurrentlyClosed: true,
				archiveManifest: {
					archiveDirectory: "/Users/source-only-host/private/archives/don01",
					headCommit: "1".repeat(40),
					persistentHeadReference: "refs/kanban/closed/don01",
					verifiedAtEpochMs: createdAt + 8_500,
					availability: "verified_recoverable",
					preservedFileCount: 3,
					selectedArtifactRelativePaths: ["README.md"],
				},
			},
		};
		const doneSummary: RuntimeTaskSessionSummary = {
			taskId,
			state: "awaiting_review",
			mode: null,
			agentId: "claude",
			workspacePath: "/non-existent/deleted/worktree/don01",
			pid: null,
			startedAt: createdAt + 1_000,
			updatedAt: createdAt + 8_000,
			lastOutputAt: createdAt + 7_000,
			reviewReason: "exit",
			exitCode: 0,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "review",
			agentNativeConversationSessionIdentity: {
				sourceAgentId: "claude",
				nativeSessionId,
				transcriptPath,
				observedAt: createdAt + 8_000,
			},
		};

		// 把原始结案记录写入源机结案历史（带非空 archiveDirectory），以验证 F05 导入重绑 taskIdentity 后不冲突且可读
		await writeTaskClosureHistoryRecord(doneCard.taskClosureSummary!);

		await mutateWorkspaceState(
			env.sourceScope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_done_card", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((col) =>
						col.id === "trash" ? { ...col, cards: [doneCard, ...col.cards] } : col,
					),
				},
				sessions: { ...state.sessions, [taskId]: doneSummary },
				value: undefined,
			}),
		);

		const capsulePath = join(env.fixture.fixtureRootDirectoryPath, "don01-done.ktc");
		const exported = await exportTaskCapsuleV1({
			workspaceId: env.sourceScope.workspaceId,
			workspacePath: env.sourceScope.workspacePath,
			taskId,
			outputPath: capsulePath,
			carrierFormat: "archive",
			allowDoneArchive: true,
		});
		expect(exported.manifest.boardColumnId).toBe("trash");
		expect(exported.manifest.transferMode).toBe("done_read_only_archive");
		expect(exported.manifest.git).toBeNull();
		expect(exported.manifest.portableClosureSummary?.outcome).toBe("delivery_accepted");

		const imported = await env.claim.importOfflineCapsule(
			{
				capsulePath,
				targetWorkspaceId: env.targetScope.workspaceId,
				keepSourceAgentPermissionMode: false,
				enableSourceReconciliation: true,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);

		expect(imported.restoredBoardColumnId).toBe("trash");
		// 不得在目标仓库创建工作树
		expect(existsSync(getTaskWorktreePath(env.targetScope.workspacePath, imported.targetTaskId))).toBe(false);

		const targetState = await loadWorkspaceState(env.targetScope.workspacePath);
		const trashCol = targetState.board.columns.find((col) => col.id === "trash");
		const restoredCard = trashCol?.cards.find((c) => c.id === imported.targetTaskId);
		expect(restoredCard).toBeDefined();
		// 宿主专属路径必须被脱敏清空，且 taskIdentity 已重绑至目标卡身份（RVF F05）
		expect(restoredCard?.taskClosureSummary?.archiveManifest.archiveDirectory).toBe("");
		expect(restoredCard?.taskClosureSummary?.details.outcome).toBe("delivery_accepted");
		expect(restoredCard?.taskClosureSummary?.taskIdentity).toEqual({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
			taskIncarnationCreatedAtEpochMs: imported.targetTaskIncarnationCreatedAtEpochMs,
		});
		// 目标机读取结案历史不报错且返回已导入的重绑历史
		const targetClosureHistory = await readTaskClosureHistory({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
			taskIncarnationCreatedAtEpochMs: imported.targetTaskIncarnationCreatedAtEpochMs,
		});
		expect(targetClosureHistory.records).toHaveLength(1);
		expect(targetClosureHistory.records[0]?.archiveManifest.archiveDirectory).toBe("");

		// RVF F15a：无工作树 Done 卡无既有 Canonical Plan 时仍从转录提取 ~/.claude/plans/*.md
		const importedDonePlans = await readTaskCanonicalPlanStoreIndex({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
			taskIncarnationCreatedAtEpochMs: imported.targetTaskIncarnationCreatedAtEpochMs,
		});
		expect(importedDonePlans.length).toBeGreaterThan(0);

		// RVF F04：在线认领入口（preview + start）也能端到端归档 Done 卡
		const onlinePreview = await env.claim.preview({
			sourcePeerInstanceId: env.sourceInstanceId,
			sourceWorkspaceId: env.sourceScope.workspaceId,
			taskIds: [taskId],
			targetWorkspaceId: env.targetScope.workspaceId,
		});
		expect(onlinePreview.source.doneReadOnlyArchiveTransferSupported).toBe(true);
		expect(onlinePreview.source.tasks[0]?.transferMode).toBe("done_read_only_archive");
		expect(onlinePreview.source.tasks[0]?.blockers).toEqual([]);
		const onlineStarted = await env.claim.start(
			{
				sourcePeerInstanceId: env.sourceInstanceId,
				sourceWorkspaceId: env.sourceScope.workspaceId,
				taskIds: [taskId],
				targetWorkspaceId: env.targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);
		expect(onlineStarted.claims).toHaveLength(1);
		const onlineDoneRecord = await waitFor(
			() => readPeerTaskClaimRecord(onlineStarted.claims[0]!.claimId),
			(r) => r?.phase === "active",
			"在线 Done 只读归档认领完成进入 active",
		);
		expect(onlineDoneRecord?.transferMode).toBe("done_read_only_archive");
		expect(
			existsSync(getTaskWorktreePath(env.targetScope.workspacePath, onlineDoneRecord!.reservedTargetTaskId)),
		).toBe(false);

		// Claude 转录已无工作树只读落位到 archived-read-only 命名空间下且可读
		const restoredSummary = targetState.sessions[imported.targetTaskId];
		expect(restoredSummary?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(nativeSessionId);
		const importedTranscriptPath = restoredSummary?.agentNativeConversationSessionIdentity?.transcriptPath;
		expect(importedTranscriptPath).toBeTruthy();
		expect(await readFile(importedTranscriptPath!, "utf8")).toContain("Done archive final report");

		// Scratch 随迁保留
		const targetScratch = resolveTaskScratchDirectoryPath({
			workspaceId: env.targetScope.workspaceId,
			taskId: imported.targetTaskId,
		});
		expect(await readFile(join(targetScratch, "closure-note.md"), "utf8")).toBe("final verification passed");
	});

	it("在线认领后 B 进入 Done：B→A 同步 claimedTaskTerminalState 并将 A 侧墓碑卡自动移入 trash（消除 Review 幽灵且保留工作树 I4），断连后恢复自动补发", async () => {
		const env = await setupDoneAndTombstoneHarness();

		// 构造两张来源卡（9ab17 在 in_progress、1af11 在 review）以真实验证 in_progress 投影过滤与 Review 幽灵清理（RVF F22）
		const seededSpecs: Array<{ taskId: string; columnId: "in_progress" | "review" }> = [
			{ taskId: "9ab17", columnId: "in_progress" },
			{ taskId: "1af11", columnId: "review" },
		];
		for (const [idx, spec] of seededSpecs.entries()) {
			const { taskId, columnId } = spec;
			const ensured = await ensureTaskWorktreeIfDoesntExist({
				cwd: env.sourceScope.workspacePath,
				taskId,
				baseRef: "main",
				worktreeMode: "branch",
			});
			if (!ensured.ok) throw new Error(ensured.error);
			await writeFile(join(ensured.path, `${taskId}.txt`), `work for ${taskId}\n`, "utf8");
			const card: RuntimeBoardCard = {
				id: taskId,
				title: `迁出任务 ${taskId}`,
				prompt: "验证墓碑终态同步",
				startInPlanMode: false,
				baseRef: "main",
				worktreeMode: "branch",
				createdAt: 1_796_500_000_000 + idx * 1_000,
				updatedAt: 1_796_500_000_000 + idx * 1_000,
			};
			await mutateWorkspaceState(
				env.sourceScope.workspacePath,
				buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_review_ghost", "test"),
				(state) => ({
					board: {
						...state.board,
						columns: state.board.columns.map((col) =>
							col.id === columnId ? { ...col, cards: [card, ...col.cards] } : col,
						),
					},
					value: undefined,
				}),
			);
		}

		// 在线认领两张卡到 B
		const started = await env.claim.start(
			{
				sourcePeerInstanceId: env.sourceInstanceId,
				sourceWorkspaceId: env.sourceScope.workspaceId,
				taskIds: ["9ab17", "1af11"],
				targetWorkspaceId: env.targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			},
			{ claimInitiator: { initiatorKind: "unidentified_local_client" }, ledgerActorEnvelope: null },
		);
		expect(started.claims).toHaveLength(2);
		const claim1 = started.claims.find((c) => c.taskId === "9ab17")!;
		const claim2 = started.claims.find((c) => c.taskId === "1af11")!;

		const activeRecords = await waitFor(
			async () => ({
				r1: await readPeerTaskClaimRecord(claim1.claimId),
				r2: await readPeerTaskClaimRecord(claim2.claimId),
			}),
			({ r1, r2 }) => r1?.phase === "active" && r2?.phase === "active",
			"两张认领卡进入 active",
		);

		// 验证 A 侧已迁出墓碑不进入 In-Progress 投影摘要
		const sourceStateReleased = await loadWorkspaceState(env.sourceScope.workspacePath);
		const inProgressProjection = collectInProgressTaskDetailsFromBoardUsingTaskSessionFacts(
			sourceStateReleased.board,
			new Map(),
		);
		expect(inProgressProjection.some((item) => item.taskId === "9ab17" || item.taskId === "1af11")).toBe(false);

		// 场景 1：A 在线时 B 将 9ab17 结案进入 Done
		await env.claim.notifyClaimedTaskReachedTerminalState({
			workspaceId: env.targetScope.workspaceId,
			taskId: activeRecords.r1!.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: activeRecords.r1!.targetTaskIncarnationCreatedAtEpochMs!,
			terminalKind: "done",
			closureOutcome: "delivery_accepted",
			closureReason: "已验收合入",
		});

		const sourceStateAfterDone = await waitFor(
			() => loadWorkspaceState(env.sourceScope.workspacePath),
			(st) => {
				const trashCard = st.board.columns.find((c) => c.id === "trash")?.cards.find((c) => c.id === "9ab17");
				return Boolean(trashCard && resolveTaskCardMovedOutTerminalState(trashCard)?.terminalKind === "done");
			},
			"A 侧 9ab17 墓碑收到 done 并自动移入 trash",
		);
		// review 列不再残留 9ab17 幽灵卡
		expect(
			sourceStateAfterDone.board.columns.find((c) => c.id === "review")?.cards.some((c) => c.id === "9ab17"),
		).toBe(false);
		// I4 铁律：A 侧工作树必须仍然保留在磁盘上（绝不静默删除）
		expect(existsSync(getTaskWorktreePath(env.sourceScope.workspacePath, "9ab17"))).toBe(true);
		const syncedRecord1 = await waitFor(
			() => readPeerTaskClaimRecord(claim1.claimId),
			(r) => r?.terminalStateSync?.state === "synced",
			"B 侧 9ab17 认领记录回写 terminalStateSync=synced",
		);
		expect(syncedRecord1?.terminalStateSync?.state).toBe("synced");

		// 场景 2：A 断连时 B 永久删除 1af11 → 先入 pending 队列 → A 重连后补发同步
		env.setSyncOnline(false);
		await env.claim.notifyClaimedTaskReachedTerminalState({
			workspaceId: env.targetScope.workspaceId,
			taskId: activeRecords.r2!.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: activeRecords.r2!.targetTaskIncarnationCreatedAtEpochMs!,
			terminalKind: "permanently_deleted",
		});
		const pendingRecord2 = await waitFor(
			() => readPeerTaskClaimRecord(claim2.claimId),
			(r) => r?.terminalStateSync?.state === "pending" && r.terminalStateSync.lastAttemptAtEpochMs !== null,
			"A 断连时 1af11 终态同步尝试失败并留在 pending",
		);
		expect(pendingRecord2?.terminalStateSync?.terminalKind).toBe("permanently_deleted");

		// A 恢复可达并触发 syncTerminalStatesToSources
		env.setSyncOnline(true);
		const syncBatch = await env.claim.syncTerminalStatesToSources({ claimIds: [claim2.claimId] });
		expect(syncBatch.results).toHaveLength(1);
		expect(syncBatch.results[0]?.outcome).toBe("synced");

		const sourceStateAfterDelete = await loadWorkspaceState(env.sourceScope.workspacePath);
		const card2InTrash = sourceStateAfterDelete.board.columns
			.find((c) => c.id === "trash")
			?.cards.find((c) => c.id === "1af11");
		expect(card2InTrash).toBeDefined();
		expect(resolveTaskCardMovedOutTerminalState(card2InTrash!)?.terminalKind).toBe("permanently_deleted");
		expect(
			sourceStateAfterDelete.board.columns.find((c) => c.id === "review")?.cards.some((c) => c.id === "1af11"),
		).toBe(false);

		// RVF F11：迟到的 done 终态通知绝不能把 A 侧已记录的 permanently_deleted 降级回 done
		const lateDoneRes = await env.release.syncClaimedTaskTerminalState(
			env.sourceScope,
			{
				originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
				originKanbanInstanceDisplayName: "Target-M2",
				peerKanbanInstanceAccessGrantId: GRANT_ID,
				actorAsResolvedByOriginKanbanInstance: null,
			},
			{
				claimId: claim2.claimId,
				sourceTask: activeRecords.r2!.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: env.targetScope.workspaceId,
					taskId: activeRecords.r2!.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: activeRecords.r2!.targetTaskIncarnationCreatedAtEpochMs!,
				},
				terminalKind: "done",
				observedAtEpochMs: Date.now() + 60_000,
				closureOutcome: "delivery_accepted",
			},
		);
		expect(lateDoneRes.outcome).toBe("already_synced");
		expect(lateDoneRes.claimedTaskTerminalState?.terminalKind).toBe("permanently_deleted");

		// RVF 复审 FR6：在途旧 done 请求迟到抛出网络错误时，绝不能把已同步的 permanently_deleted 改回 pending
		let rejectStaleDone!: (error: Error) => void;
		let staleDoneStartedResolve!: () => void;
		const staleDoneStarted = new Promise<void>((resolve) => {
			staleDoneStartedResolve = resolve;
		});
		const staleDoneGate = new Promise<never>((_resolve, reject) => {
			rejectStaleDone = reject;
		});
		env.setTerminalSyncInterceptor(async (input, proceed) => {
			if (input.claimId === claim1.claimId && input.terminalKind === "done") {
				staleDoneStartedResolve();
				return await staleDoneGate;
			}
			return await proceed();
		});
		// 1) 重置 claim1 的终态同步状态后发起一笔会挂起并迟到超时的 done 同步
		await mutatePeerTaskClaimRecord(claim1.claimId, (current) => ({
			next: current ? { ...current, terminalStateSync: null } : null,
			result: undefined,
		}));
		await env.claim.notifyClaimedTaskReachedTerminalState({
			workspaceId: env.targetScope.workspaceId,
			taskId: activeRecords.r1!.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: activeRecords.r1!.targetTaskIncarnationCreatedAtEpochMs!,
			terminalKind: "done",
		});
		await staleDoneStarted;

		// 2) 在旧 done 挂起期间，该卡升级为 permanently_deleted 并同步成功进入 synced
		await env.claim.notifyClaimedTaskReachedTerminalState({
			workspaceId: env.targetScope.workspaceId,
			taskId: activeRecords.r1!.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: activeRecords.r1!.targetTaskIncarnationCreatedAtEpochMs!,
			terminalKind: "permanently_deleted",
		});
		await waitFor(
			() => readPeerTaskClaimRecord(claim1.claimId),
			(r) => r?.terminalStateSync?.terminalKind === "permanently_deleted" && r.terminalStateSync.state === "synced",
			"claim1 升级为 permanently_deleted 并完成 synced",
		);

		// 3) 此时旧 done 请求迟到超时抛错 → 记录必须仍保持 permanently_deleted + synced，不得回退 pending
		rejectStaleDone(unreachableError());
		await new Promise((resolve) => setTimeout(resolve, 40));
		env.setTerminalSyncInterceptor(null);
		const recordAfterLateError = await readPeerTaskClaimRecord(claim1.claimId);
		expect(recordAfterLateError?.terminalStateSync?.terminalKind).toBe("permanently_deleted");
		expect(recordAfterLateError?.terminalStateSync?.state).toBe("synced");
	});
});
