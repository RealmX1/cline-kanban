import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { join } from "node:path";
import { type TRPCClient, TRPCClientError } from "@trpc/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { PeerTaskClaimRecord } from "../../../src/core/peer-task-claim-local-contract";
import type { TaskCreationOrigin } from "../../../src/core/task-creation-origin-contract";
import type { TaskMainSessionHandoverMaterial } from "../../../src/core/task-main-session-handover-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { notePeerKanbanInstanceAccessTokenRejected } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import {
	mutatePeerTaskClaimRecord,
	readPeerTaskClaimRecord,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-record-store";
import {
	createPeerTaskClaimService,
	type PeerTaskClaimService,
	resolveClaimedTaskAgentPermissionModeCeiling,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-service";
import {
	createPeerTaskReleaseService,
	type PeerTaskReleaseService,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { writeTaskCardPeerInstanceOwnershipTransfer } from "../../../src/state/task-peer-instance-ownership-transfer-card-writes";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
} from "../../../src/state/workspace-state";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";
import { ensureTaskWorktreeIfDoesntExist } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

// 认领服务层测试夹具：同一进程里起来源 A 的迁出服务与本机 B 的认领服务，用一个可注入故障的假对端客户端把两者接起来
//（直接调 A 的服务方法，不经网络）。两侧共用一个隔离 HOME，但各是独立的仓库与 workspace。
//
// 故障按接口注入：unreachable（连不上）、unauthorized（401，撤权）、forbidden（403，档位不够）、not_found（来源找不到记录）、
// drop_response（来源照常处理，应答丢失）。

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

const SOURCE_PEER_INSTANCE_ID = "aaaaaaaaaaaa";
const LOCAL_PEER_INSTANCE_ID = "bbbbbbbbbbbb";
const GRANT_ID = "grant-claim-harness";
const SOURCE_TASK_ID = "clm01";
const SOURCE_TASK_CREATED_AT = 1_000;

type PeerFault = "online" | "unreachable" | "unauthorized" | "forbidden" | "peer_error" | "not_found" | "drop_response";
type PeerOperation =
	| "preview"
	| "request"
	| "getStatus"
	| "readMaterialBlob"
	| "commit"
	| "cancel"
	| "acknowledge"
	| "getTaskCreationOrigin";

const unreachableError = () => new TRPCClientError("fetch failed");
const httpError = (code: "UNAUTHORIZED" | "FORBIDDEN" | "INTERNAL_SERVER_ERROR", httpStatus: number) =>
	new TRPCClientError(code, {
		result: { error: { code: -32001, message: code, data: { code, httpStatus } } },
	});

const openServices: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
	for (const service of openServices.splice(0).reverse()) await service.close();
	vi.unstubAllEnvs();
});

const origin: PeerKanbanInstanceRequestOrigin = {
	originPersistentKanbanInstanceId: LOCAL_PEER_INSTANCE_ID,
	originKanbanInstanceDisplayName: "B",
	peerKanbanInstanceAccessGrantId: GRANT_ID,
	actorAsResolvedByOriginKanbanInstance: null,
};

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

async function harness(
	options: {
		creationOrigin?: () => TaskCreationOrigin;
		// 来源卡带一条主会话摘要（Claude，没有原生身份：认领后主会话 fallback 成全新会话）。
		seedSourceMainSession?: boolean;
		collectTaskMainSessionHandoverMaterial?: () => Promise<TaskMainSessionHandoverMaterial>;
		// 来源卡没有工作树（从未启动的 Backlog 卡）：只迁卡片。
		withoutSourceWorktree?: boolean;
		// 另外几张带工作树的来源卡（批量认领用）。
		additionalSourceTaskIds?: string[];
		// 来源仓库里加一段本机仓库没有的共享历史（字节数）：每张卡的 bundle 都要带上它，批量时只带一次。
		sharedSourceHistoryBytes?: number;
		// 来源卡的 base ref（缺省 main）。
		sourceCardBaseRef?: string;
	} = {},
) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
	const source = fixture.createNonBareRepository({
		repositoryDirectoryName: "claim-source-project",
		initialBranchName: "main",
	});
	await writeFile(join(source.repositoryPath, "initial.txt"), "来源\n");
	if (options.sharedSourceHistoryBytes)
		await writeFile(
			join(source.repositoryPath, "shared-history.bin"),
			// 随机字节：压不下去，体量就是共享历史本身。
			randomBytes(options.sharedSourceHistoryBytes),
		);
	source.commitAllRepositoryFilesAtDate({ message: "来源仓库", authorAndCommitterIsoDate: "2026-01-01T00:00:00Z" });
	const target = fixture.createNonBareRepository({
		repositoryDirectoryName: "claim-target-project",
		initialBranchName: "main",
	});
	await writeFile(join(target.repositoryPath, "target.txt"), "本机\n");
	target.commitAllRepositoryFilesAtDate({ message: "本机仓库", authorAndCommitterIsoDate: "2026-01-02T00:00:00Z" });
	await loadWorkspaceState(source.repositoryPath);
	await loadWorkspaceState(target.repositoryPath);
	const sourceScope = {
		workspaceId: (await loadWorkspaceContext(source.repositoryPath)).workspaceId,
		workspacePath: source.repositoryPath,
	};
	const targetScope = {
		workspaceId: (await loadWorkspaceContext(target.repositoryPath)).workspaceId,
		workspacePath: target.repositoryPath,
	};
	await updatePeerKanbanInstanceAccessLocalSettings({ releasesTasksToPeerInstances: true });
	await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId: SOURCE_PEER_INSTANCE_ID,
		displayName: "A",
		ingressBaseUrl: "http://127.0.0.1:9",
		grantId: GRANT_ID,
		accessToken: "t".repeat(43),
		addedAtEpochMs: 1,
	});
	const sourceTaskIds = [SOURCE_TASK_ID, ...(options.additionalSourceTaskIds ?? [])];
	const sourceCards: RuntimeBoardCard[] = sourceTaskIds.map((taskId, index) => ({
		id: taskId,
		title: `要认领的任务 ${taskId}`,
		prompt: "正文",
		startInPlanMode: false,
		baseRef: options.sourceCardBaseRef ?? "main",
		createdAt: SOURCE_TASK_CREATED_AT + index,
		updatedAt: SOURCE_TASK_CREATED_AT + index,
	}));
	await mutateWorkspaceState(
		source.repositoryPath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed", "test"),
		(state) => ({
			board: {
				...state.board,
				columns: state.board.columns.map((column) =>
					column.id === "in_progress" ? { ...column, cards: [...sourceCards, ...column.cards] } : column,
				),
			},
			value: undefined,
		}),
	);
	for (const taskId of options.additionalSourceTaskIds ?? []) {
		const ensured = await ensureTaskWorktreeIfDoesntExist({ cwd: source.repositoryPath, taskId, baseRef: "main" });
		if (!ensured.ok) throw new Error(ensured.error);
		await writeFile(join(ensured.path, `${taskId}.txt`), `${taskId} 的改动\n`);
	}
	let sourceWorktreePath = "";
	if (!options.withoutSourceWorktree) {
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: source.repositoryPath,
			taskId: SOURCE_TASK_ID,
			baseRef: "main",
		});
		if (!ensured.ok) throw new Error(ensured.error);
		sourceWorktreePath = ensured.path;
		await writeFile(join(sourceWorktreePath, "initial.txt"), "冻结前改过\n");
		await writeFile(join(sourceWorktreePath, "untracked.txt"), "未跟踪\n");
	}
	if (options.seedSourceMainSession)
		await mutateWorkspaceState(
			source.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed", "test"),
			(state) => ({
				board: state.board,
				sessions: {
					...state.sessions,
					[SOURCE_TASK_ID]: {
						taskId: SOURCE_TASK_ID,
						state: "awaiting_review",
						mode: null,
						agentId: "claude",
						workspacePath: sourceWorktreePath,
						pid: null,
						startedAt: 1,
						updatedAt: 2,
						lastOutputAt: 3,
						reviewReason: "exit",
						exitCode: 0,
						lastHookAt: 4,
						latestHookActivity: null,
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "review",
					} as RuntimeTaskSessionSummary,
				},
				value: undefined,
			}),
		);

	const release: PeerTaskReleaseService = createPeerTaskReleaseService({
		listTaskSessionSummariesLiveInRuntimeProcessMemory: () => [],
		stopTaskConversationSession: async () => ({ error: null }),
		resolveWorkspacePathById: async () => source.repositoryPath,
		broadcastRuntimeWorkspaceStateUpdated: () => undefined,
		warn: () => undefined,
		freezePollIntervalMs: 10,
		releaseBatchBarrierTimeoutMs: 10_000,
		...(options.collectTaskMainSessionHandoverMaterial
			? { collectTaskMainSessionHandoverMaterial: options.collectTaskMainSessionHandoverMaterial }
			: {}),
	});
	openServices.push(release);

	const faults: Partial<Record<PeerOperation, PeerFault>> = {};
	const calls: PeerOperation[] = [];
	// 从来源读到的材料字节数（批量与逐张的效率对照）。
	const transfer = { materialBytes: 0, materialBytesBySha: new Map<string, number>() };
	// 每次调用前执行的钩子（例如在材料读取途中观察到撤权）。
	const beforeCall: Partial<Record<PeerOperation, () => void>> = {};
	const handle = async <T>(operation: PeerOperation, run: () => Promise<T>, notFound?: () => T): Promise<T> => {
		calls.push(operation);
		beforeCall[operation]?.();
		const fault = faults[operation] ?? "online";
		if (fault === "unreachable") throw unreachableError();
		if (fault === "unauthorized") throw httpError("UNAUTHORIZED", 401);
		if (fault === "forbidden") throw httpError("FORBIDDEN", 403);
		if (fault === "peer_error") throw httpError("INTERNAL_SERVER_ERROR", 500);
		if (fault === "not_found" && notFound) return notFound();
		const result = await run();
		if (fault === "drop_response") throw unreachableError();
		return result;
	};
	const fakeClient = {
		taskPeerRelease: {
			preview: {
				query: (input: Parameters<PeerTaskReleaseService["preview"]>[1]) =>
					handle("preview", () => release.preview(sourceScope, input)),
			},
			request: {
				mutate: (input: Parameters<PeerTaskReleaseService["request"]>[2]) =>
					handle("request", () => release.request(sourceScope, origin, input)),
			},
			getStatus: {
				query: (input: { claimIds: string[] }) =>
					handle(
						"getStatus",
						() => release.getStatus(sourceScope, origin, input.claimIds),
						() => ({ releases: input.claimIds.map((claimId) => ({ found: false as const, claimId })) }),
					),
			},
			readMaterialBlob: {
				query: (input: Parameters<PeerTaskReleaseService["readMaterialBlob"]>[2]) =>
					handle("readMaterialBlob", async () => {
						const chunk = await release.readMaterialBlob(sourceScope, origin, input);
						const bytes = Buffer.from(chunk.dataBase64, "base64").length;
						transfer.materialBytes += bytes;
						transfer.materialBytesBySha.set(
							input.blobSha256,
							(transfer.materialBytesBySha.get(input.blobSha256) ?? 0) + bytes,
						);
						return chunk;
					}),
			},
			commit: {
				mutate: (input: Parameters<PeerTaskReleaseService["commit"]>[2]) =>
					handle(
						"commit",
						() => release.commit(sourceScope, origin, input),
						() => ({
							outcome: "rejected" as const,
							message: "找不到这次认领。",
							status: { found: false as const, claimId: input.claimId },
						}),
					),
			},
			cancel: {
				mutate: (input: { claimId: string }) =>
					handle(
						"cancel",
						() => release.cancelFromClaimingInstance(sourceScope, origin, input.claimId),
						() => ({
							outcome: "not_found" as const,
							status: { found: false as const, claimId: input.claimId },
						}),
					),
			},
			acknowledge: {
				mutate: (input: { claimId: string }) =>
					handle("acknowledge", () => release.acknowledge(sourceScope, origin, input.claimId)),
			},
		},
		workspace: {
			getState: {
				query: () => handle("getState" as PeerOperation, () => loadWorkspaceState(source.repositoryPath)),
			},
		},
		workUnit: {
			getTaskCreationOrigin: {
				query: () =>
					handle("getTaskCreationOrigin", async () => {
						if (!options.creationOrigin) throw unreachableError();
						return { taskCreationOrigin: options.creationOrigin() };
					}),
			},
		},
	};
	const recordedCreationOriginImports: string[] = [];
	const createClaimService = () => {
		const service = createPeerTaskClaimService({
			broadcastRuntimeWorkspaceStateUpdated: () => undefined,
			warn: () => undefined,
			pollIntervalMs: 20,
			heartbeatIntervalMs: 60_000,
			copyReconciliationInitialDelayMs: 40,
			copyReconciliationMaximumDelayMs: 80,
			readLocalPersistentKanbanInstanceId: async () => LOCAL_PEER_INSTANCE_ID,
			recordTaskCreationOriginImport: (input, onRecorded) => {
				recordedCreationOriginImports.push(input.claimId);
				void onRecorded();
			},
			// 假客户端只实现认领用到的那几个接口。
			createPeerClient: () => fakeClient as unknown as TRPCClient<RuntimeAppRouter>,
		});
		openServices.push(service);
		service.startRecovery();
		return service;
	};
	const claim = createClaimService();

	const startClaims = async (taskIds: string[]) => {
		const response = await claim.start(
			{
				sourcePeerInstanceId: SOURCE_PEER_INSTANCE_ID,
				sourceWorkspaceId: sourceScope.workspaceId,
				taskIds,
				targetWorkspaceId: targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			},
			{ claimInitiator: { initiatorKind: "web_ui_user" }, ledgerActorEnvelope: null },
		);
		return response.claims.map((entry) => entry.claimId);
	};
	const startClaim = async (service: PeerTaskClaimService = claim) => {
		const response = await service.start(
			{
				sourcePeerInstanceId: SOURCE_PEER_INSTANCE_ID,
				sourceWorkspaceId: sourceScope.workspaceId,
				taskIds: [SOURCE_TASK_ID],
				targetWorkspaceId: targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			},
			{ claimInitiator: { initiatorKind: "web_ui_user" }, ledgerActorEnvelope: null },
		);
		const claimId = response.claims[0]?.claimId;
		if (!claimId) throw new Error(`认领没有启动：${JSON.stringify(response.notStarted)}`);
		return claimId;
	};
	const readRecord = async (claimId: string) => {
		const record = await readPeerTaskClaimRecord(claimId);
		if (!record) throw new Error("没有认领记录");
		return record;
	};
	const waitForRecord = (claimId: string, accept: (record: PeerTaskClaimRecord) => boolean, label: string) =>
		waitFor(() => readRecord(claimId), accept, label);
	const findCard = async (workspaceId: string, taskId: string) => {
		for (const column of (await loadWorkspaceBoardById(workspaceId)).columns) {
			const card = column.cards.find((candidate) => candidate.id === taskId);
			if (card) return { card, columnId: column.id };
		}
		return null;
	};
	const sourceCard = async () => (await findCard(sourceScope.workspaceId, SOURCE_TASK_ID))?.card;
	const targetCard = async (record: PeerTaskClaimRecord) =>
		findCard(targetScope.workspaceId, record.reservedTargetTaskId);
	const sourceStatus = async (claimId: string) =>
		(await release.getStatus(sourceScope, origin, [claimId])).releases[0];

	// 认领推进到「已向来源提交、来源不可达」：commit 发不出去，作业按退避重试。
	const stallAtCommitSent = async () => {
		faults.commit = "unreachable";
		const claimId = await startClaim();
		await waitForRecord(claimId, (record) => record.phase === "commit_sent", "进入 commit_sent");
		await waitFor(
			() => Promise.resolve(calls.filter((call) => call === "commit").length),
			(count) => count >= 1,
			"commit 被调用",
		);
		return claimId;
	};
	// 把本机卡移到某一列（null：从看板上删除）。
	const moveTargetCard = async (record: PeerTaskClaimRecord, toColumnId: RuntimeBoardCard["id"] | null) =>
		await mutateWorkspaceState(
			target.repositoryPath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_move", "test"),
			(state) => {
				const moved = state.board.columns
					.flatMap((column) => column.cards)
					.find((card) => card.id === record.reservedTargetTaskId);
				if (!moved) throw new Error("找不到本机卡");
				return {
					board: {
						...state.board,
						columns: state.board.columns.map((column) => ({
							...column,
							cards:
								column.id === toColumnId
									? [moved, ...column.cards.filter((card) => card.id !== moved.id)]
									: column.cards.filter((card) => card.id !== moved.id),
						})),
					},
					value: undefined,
				};
			},
		);
	const copy = async (claimId: string) => {
		const result = await claim.copyAsIndependentTask(claimId, {
			userQuote: "来源机器坏了，复制过来接着做",
			sourceReference: "测试",
		});
		expect(result.copied).toBe(true);
		return result;
	};

	return {
		source,
		target,
		sourceScope,
		targetScope,
		sourceWorktreePath,
		release,
		claim,
		createClaimService,
		faults,
		calls,
		beforeCall,
		recordedCreationOriginImports,
		transfer,
		sourceTaskIds,
		startClaims,
		startClaim,
		readRecord,
		waitForRecord,
		sourceCard,
		targetCard,
		sourceStatus,
		stallAtCommitSent,
		moveTargetCard,
		copy,
	};
}

describe("认领服务：复制为独立新任务之后与来源的对账", () => {
	it("来源先不可达、重连时仍冻结：补发 commit，复制卡转为正常认领，来源变为已迁出", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		const copied = await h.readRecord(claimId);
		expect(copied.phase).toBe("copied_as_independent_task");
		expect(copied.copyReconciliation?.state).toBe("watching");
		const copiedCard = (await h.targetCard(copied))?.card;
		expect(copiedCard?.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "copied_from_peer_instance_without_release_evidence",
			sourceReconciliation: { state: "watching" },
		});
		// 来源不可达期间一直等，不收口。
		const watching = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.lastObservedSourcePhase === "unreachable",
			"观察到来源不可达",
		);
		expect(watching.copyReconciliation?.state).toBe("watching");
		expect(watching.copyReconciliation?.nextCheckAtEpochMs).not.toBeNull();
		// 来源恢复：仍冻结，补发 commit。
		h.faults.getStatus = "online";
		h.faults.commit = "online";
		const upgraded = await h.waitForRecord(claimId, (record) => record.phase === "active", "转为正常认领");
		expect(upgraded.outcome?.code).toBe("reconciled_after_copy");
		expect(upgraded.copyReconciliation?.state).toBe("upgraded_to_claim");
		expect((await h.targetCard(upgraded))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "claimed_from_peer_instance",
			phase: "active",
		});
		expect(await h.sourceStatus(claimId)).toMatchObject({ found: true, phase: "released" });
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "releasing_to_peer_instance",
			phase: "released",
		});
		await h.waitForRecord(claimId, (record) => record.sourceAcknowledgedAtEpochMs !== null, "向来源确认");
	});

	it("commit 早已在来源生效、只是应答丢失：复制之后查到 released，同样转为正常认领", { timeout: 60_000 }, async () => {
		const h = await harness();
		h.faults.commit = "drop_response";
		const claimId = await h.startClaim();
		await waitFor(
			() => h.sourceStatus(claimId),
			(status) => status?.found === true && status.phase === "released",
			"来源已迁出",
		);
		h.faults.getStatus = "unreachable";
		h.faults.cancel = "unreachable";
		await h.waitForRecord(claimId, (record) => record.phase === "commit_sent", "停在 commit_sent");
		await h.copy(claimId);
		h.faults.getStatus = "online";
		const upgraded = await h.waitForRecord(claimId, (record) => record.phase === "active", "转为正常认领");
		expect(upgraded.outcome?.code).toBe("reconciled_after_copy");
	});

	it("来源所属用户在复制之后取消了迁出：标记分叉，来源卡解除围栏", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		await h.release.cancelAsOwningUser(h.sourceScope, claimId);
		h.faults.getStatus = "online";
		const diverged = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.state === "diverged",
			"标记分叉",
		);
		expect(diverged.phase).toBe("copied_as_independent_task");
		expect((await h.targetCard(diverged))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "copied_from_peer_instance_without_release_evidence",
			sourceReconciliation: { state: "diverged", sourceAbortReason: "cancelled_by_owning_user" },
		});
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
	});

	it("冻结之后来源工作树被改动：补发的 commit 被来源中止，标记分叉", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		await h.copy(claimId);
		await writeFile(join(h.sourceWorktreePath, "untracked.txt"), "冻结之后又改了\n");
		h.faults.commit = "online";
		const diverged = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.state === "diverged",
			"标记分叉",
		);
		expect((await h.targetCard(diverged))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			sourceReconciliation: { state: "diverged", sourceAbortReason: "source_changed_after_freeze" },
		});
		expect(await h.sourceStatus(claimId)).toMatchObject({
			phase: "aborted",
			abortReason: "source_changed_after_freeze",
		});
	});

	it("来源连续找不到这次认领：到上限才停止对账", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "not_found";
		await h.copy(claimId);
		await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.consecutiveNotFoundCount === 1,
			"第一次找不到",
		);
		const stopped = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.state === "stopped",
			"停止对账",
		);
		expect(stopped.copyReconciliation?.consecutiveNotFoundCount).toBe(3);
		expect(stopped.copyReconciliation?.message).toContain("连续 3 次找不到");
		expect((await h.targetCard(stopped))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			sourceReconciliation: { state: "stopped" },
		});
	});

	it("来源拒绝访问（401）：停止对账，复制卡照常是独立卡", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unauthorized";
		await h.copy(claimId);
		const stopped = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.state === "stopped",
			"停止对账",
		);
		expect(stopped.phase).toBe("copied_as_independent_task");
		expect(stopped.copyReconciliation?.message).toContain("来源拒绝访问");
		expect(stopped.custodianRuntimeProcessInstanceId).toBeNull();
	});

	it("本机复制卡已在 Done（已结案）：照样补发 commit 转为认领，来源卡变为已迁出", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		await h.moveTargetCard(await h.readRecord(claimId), "trash");
		h.faults.getStatus = "online";
		h.faults.commit = "online";
		const upgraded = await h.waitForRecord(claimId, (record) => record.phase === "active", "转为正常认领");
		expect(upgraded.outcome?.code).toBe("reconciled_after_copy");
		expect(await h.targetCard(upgraded)).toMatchObject({
			columnId: "trash",
			card: { taskPeerInstanceOwnershipTransfer: { role: "claimed_from_peer_instance", phase: "active" } },
		});
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({ phase: "released" });
	});

	it("本机复制卡已从看板上删除：请来源解除围栏并停止对账", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		await h.moveTargetCard(await h.readRecord(claimId), null);
		const stopped = await h.waitForRecord(
			claimId,
			(latest) => latest.copyReconciliation?.state === "stopped",
			"停止对账",
		);
		expect(stopped.copyReconciliation?.message).toContain("已请来源解除围栏");
		expect(await h.sourceStatus(claimId)).toMatchObject({
			phase: "aborted",
			abortReason: "cancelled_by_claiming_instance",
		});
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
	});

	it("来源早已迁出、本机复制卡却已删除：记为转认领但需要人工处理，不向来源确认", { timeout: 60_000 }, async () => {
		const h = await harness();
		h.faults.commit = "drop_response";
		const claimId = await h.startClaim();
		await waitFor(
			() => h.sourceStatus(claimId),
			(status) => status?.found === true && status.phase === "released",
			"来源已迁出",
		);
		h.faults.getStatus = "unreachable";
		await h.waitForRecord(claimId, (record) => record.phase === "commit_sent", "停在 commit_sent");
		await h.copy(claimId);
		await h.moveTargetCard(await h.readRecord(claimId), null);
		h.faults.getStatus = "online";
		const settled = await h.waitForRecord(claimId, (record) => record.phase === "active", "记录收口");
		expect(settled.outcome?.message).toContain("需要人工处理");
		await new Promise((resolveWait) => setTimeout(resolveWait, 300));
		expect(h.calls).not.toContain("acknowledge");
		expect((await h.readRecord(claimId)).sourceAcknowledgedAtEpochMs).toBeNull();
		expect(await h.sourceStatus(claimId)).toMatchObject({ phase: "released", acknowledgedAtEpochMs: null });
	});

	it("本机卡被再次迁走：停止对账，不动卡", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		const record = await h.readRecord(claimId);
		const otherClaimId = randomUUID();
		await writeTaskCardPeerInstanceOwnershipTransfer({
			workspaceId: h.targetScope.workspaceId,
			workspacePath: h.targetScope.workspacePath,
			taskId: record.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs as number,
			expectedClaimIdBeforeWrite: claimId,
			nextTransfer: {
				role: "releasing_to_peer_instance",
				claimId: otherClaimId,
				claimingPeerInstance: { persistentKanbanInstanceId: "cccccccccccc", displayName: "C", grantId: "g-c" },
				phase: "requested",
				busyStrategy: "wait_until_ready",
				requestedAtEpochMs: 1,
				lastChangedAtEpochMs: 1,
			},
			intent: buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_rerelease", "test"),
		});
		const stopped = await h.waitForRecord(
			claimId,
			(latest) => latest.copyReconciliation?.state === "stopped",
			"停止对账",
		);
		expect(stopped.copyReconciliation?.message).toContain("再次迁走");
		expect((await h.targetCard(stopped))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "releasing_to_peer_instance",
			claimId: otherClaimId,
		});
	});

	it("上次已把卡转为认领、记录还没收口就重启：恢复后只把记录收口并向来源确认", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		await h.copy(claimId);
		await h.claim.close();
		const record = await h.readRecord(claimId);
		// 来源已确认迁出、本机卡已写成认领，记录仍是复制后的 watching（两次写入之间进程退出）。
		if (!record.readbackEvidence || record.targetTaskIncarnationCreatedAtEpochMs === null)
			throw new Error("缺少回读证据");
		const committed = await h.release.commit(h.sourceScope, origin, {
			claimId,
			readbackEvidence: record.readbackEvidence,
			claimedTaskOnPeerInstance: {
				workspaceId: h.targetScope.workspaceId,
				taskId: record.reservedTargetTaskId,
				taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
			},
		});
		expect(committed.outcome).toBe("released");
		await writeTaskCardPeerInstanceOwnershipTransfer({
			workspaceId: h.targetScope.workspaceId,
			workspacePath: h.targetScope.workspacePath,
			taskId: record.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
			expectedClaimIdBeforeWrite: claimId,
			nextTransfer: {
				role: "claimed_from_peer_instance",
				claimId,
				sourcePeerInstance: record.sourcePeerInstance,
				sourceTask: record.sourceTask,
				phase: "active",
				claimInitiator: record.claimInitiator,
				lastChangedAtEpochMs: 1,
			},
			intent: buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_upgrade", "test"),
		});
		h.faults.getStatus = "online";
		h.createClaimService();
		const upgraded = await h.waitForRecord(
			claimId,
			(latest) => latest.phase === "active" && latest.sourceAcknowledgedAtEpochMs !== null,
			"记录收口并确认",
		);
		expect(upgraded.copyReconciliation?.state).toBe("upgraded_to_claim");
		expect(upgraded.outcome?.code).toBe("reconciled_after_copy");
	});

	it(
		"commit 被降到只读、已排了一个租约周期之后的恢复，复制后的第一轮对账仍按自己的间隔进行",
		{ timeout: 60_000 },
		async () => {
			const h = await harness();
			h.faults.commit = "forbidden";
			const claimId = await h.startClaim();
			await h.waitForRecord(
				claimId,
				(record) => record.phase === "commit_sent" && Boolean(record.lastError?.message.includes("降低了访问档位")),
				"commit 被降档拒绝",
			);
			await h.copy(claimId);
			h.faults.commit = "online";
			const upgraded = await h.waitForRecord(claimId, (record) => record.phase === "active", "转为正常认领");
			expect(upgraded.outcome?.code).toBe("reconciled_after_copy");
		},
	);

	it("复制之后补发 commit 被降到只读：不再续租，过一个租约周期再查", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.commit = "forbidden";
		await h.copy(claimId);
		const watching = await h.waitForRecord(
			claimId,
			(record) => Boolean(record.copyReconciliation?.message?.includes("补发 commit 需要 operate")),
			"降档后等租约周期",
		);
		expect(watching.copyReconciliation?.state).toBe("watching");
		expect(
			(watching.copyReconciliation?.nextCheckAtEpochMs ?? 0) -
				(watching.copyReconciliation?.lastCheckedAtEpochMs ?? 0),
		).toBeGreaterThanOrEqual(10 * 60 * 1000);
	});

	it("补发 commit 连续被来源报错：到上限停止对账，不再续租", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.commit = "peer_error";
		await h.copy(claimId);
		const stopped = await h.waitForRecord(
			claimId,
			(record) => record.copyReconciliation?.state === "stopped",
			"停止对账",
		);
		expect(stopped.copyReconciliation?.message).toContain("连续 5 次");
		// 来源没被取消：不再续租之后由它自己的租约到期解除围栏。
		expect(await h.sourceStatus(claimId)).toMatchObject({ phase: "frozen" });
	});

	const stopRequest = {
		authorization: { userQuote: "不用再等来源了", sourceReference: "测试" },
		initiator: { initiatorKind: "web_ui_user" as const },
	};

	it(
		"本机用户停止对账：请来源解除围栏，复制卡记为已停止；没有来源关系快照时如实返回",
		{ timeout: 60_000 },
		async () => {
			const h = await harness();
			const claimId = await h.stallAtCommitSent();
			h.faults.getStatus = "unreachable";
			await h.copy(claimId);
			expect(await h.claim.readSourceRelationNeighborhoodSnapshot(claimId)).toEqual({
				state: "not_captured",
				snapshot: null,
			});
			const result = await h.claim.stopCopyReconciliation(claimId, stopRequest);
			expect(result.stopped).toBe(true);
			expect(result.record?.copyReconciliation).toMatchObject({ state: "stopped" });
			expect(result.record?.copyReconciliation?.message).toContain("已请来源解除围栏");
			expect(
				(await h.targetCard(await h.readRecord(claimId)))?.card.taskPeerInstanceOwnershipTransfer,
			).toMatchObject({
				sourceReconciliation: { state: "stopped" },
			});
			expect(await h.sourceStatus(claimId)).toMatchObject({ phase: "aborted" });
			expect((await h.claim.stopCopyReconciliation(claimId, stopRequest)).stopped).toBe(false);
			expect((await h.readRecord(claimId)).copyReconciliation?.stopRequest).toMatchObject({
				initiator: { initiatorKind: "web_ui_user" },
				authorization: { userQuote: "不用再等来源了" },
			});
		},
	);

	it("停止对账时来源不可达：如实记为来源结果未知，不写成两边各自独立", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		h.faults.getStatus = "unreachable";
		h.faults.cancel = "unreachable";
		await h.copy(claimId);
		const result = await h.claim.stopCopyReconciliation(claimId, stopRequest);
		expect(result.stopped).toBe(true);
		expect(result.record?.copyReconciliation?.message).toContain("来源上的结果未知");
	});

	it("停止对账时发现来源其实已迁出：转为正常认领，返回值说明是转认领而不是失败", { timeout: 60_000 }, async () => {
		const h = await harness();
		h.faults.commit = "drop_response";
		const claimId = await h.startClaim();
		await waitFor(
			() => h.sourceStatus(claimId),
			(status) => status?.found === true && status.phase === "released",
			"来源已迁出",
		);
		h.faults.getStatus = "unreachable";
		await h.waitForRecord(claimId, (record) => record.phase === "commit_sent", "停在 commit_sent");
		await h.copy(claimId);
		const result = await h.claim.stopCopyReconciliation(claimId, stopRequest);
		expect(result).toMatchObject({ stopped: false, upgradedToClaim: true });
		expect(result.record?.phase).toBe("active");
	});

	it("复制决定已落盘、复制途中中断：重启后的作业把复制做完并开始对账", { timeout: 60_000 }, async () => {
		const h = await harness();
		const claimId = await h.stallAtCommitSent();
		await h.claim.close();
		// 模拟「复制决定落盘之后、复制做完之前」进程退出。
		await mutatePeerTaskClaimRecord(claimId, (current) => ({
			next: current
				? {
						...current,
						custodianRuntimeProcessInstanceId: null,
						copyAsIndependentTaskRequest: {
							requestedAtEpochMs: Date.now(),
							authorization: { userQuote: "复制过来", sourceReference: "测试" },
						},
					}
				: null,
			result: undefined,
		}));
		h.faults.getStatus = "unreachable";
		h.createClaimService();
		const copied = await h.waitForRecord(
			claimId,
			(record) => record.phase === "copied_as_independent_task",
			"复制做完",
		);
		expect(copied.copyReconciliation?.state).toBe("watching");
		h.faults.getStatus = "online";
		h.faults.commit = "online";
		await h.waitForRecord(claimId, (record) => record.phase === "active", "重连后转为正常认领");
	});
});

describe("认领服务：发起时的绑定与权限上限", () => {
	it("发起时来源卡已换代（与预检时看到的不是同一张）就不认领", { timeout: 60_000 }, async () => {
		const h = await harness();
		const response = await h.claim.start(
			{
				sourcePeerInstanceId: SOURCE_PEER_INSTANCE_ID,
				sourceWorkspaceId: h.sourceScope.workspaceId,
				taskIds: [SOURCE_TASK_ID],
				targetWorkspaceId: h.targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
				expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: { [SOURCE_TASK_ID]: SOURCE_TASK_CREATED_AT + 1 },
			},
			{ claimInitiator: { initiatorKind: "web_ui_user" }, ledgerActorEnvelope: null },
		);
		expect(response.claims).toEqual([]);
		expect(response.notStarted[0]?.message).toContain("已经换代");
		expect(await h.sourceStatus(randomUUID())).toMatchObject({ found: false });
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
	});

	it("权限档位上限：默认收紧到本机默认档；授权保留时上限是来源卡自己的档位，侧会话更宽的照样收紧", () => {
		expect(
			resolveClaimedTaskAgentPermissionModeCeiling(
				{ keepSourceAgentPermissionMode: false },
				"ask_for_every_tool_use",
				"bypass_all_permission_prompts",
			),
		).toBe("ask_for_every_tool_use");
		expect(
			resolveClaimedTaskAgentPermissionModeCeiling(
				{ keepSourceAgentPermissionMode: true },
				"ask_for_every_tool_use",
				"auto_approve_file_edits_only",
			),
		).toBe("auto_approve_file_edits_only");
		expect(
			resolveClaimedTaskAgentPermissionModeCeiling(
				{ keepSourceAgentPermissionMode: true },
				"auto_approve_file_edits_only",
				"ask_for_every_tool_use",
			),
		).toBe("auto_approve_file_edits_only");
	});
});

describe("认领服务：没有工作树的卡只迁卡片", () => {
	it("本机仓库解析不了来源卡的 base ref 时不发起只迁卡片的认领", { timeout: 60_000 }, async () => {
		const h = await harness({ withoutSourceWorktree: true, sourceCardBaseRef: "feature/only-on-source" });
		const response = await h.claim.start(
			{
				sourcePeerInstanceId: SOURCE_PEER_INSTANCE_ID,
				sourceWorkspaceId: h.sourceScope.workspaceId,
				taskIds: [SOURCE_TASK_ID],
				targetWorkspaceId: h.targetScope.workspaceId,
				busyStrategy: "wait_until_ready",
				keepSourceAgentPermissionMode: false,
			},
			{ claimInitiator: { initiatorKind: "web_ui_user" }, ledgerActorEnvelope: null },
		);
		expect(response.claims).toEqual([]);
		expect(response.notStarted[0]?.blockers.map((blocker) => blocker.code)).toContain(
			"card_only_base_ref_missing_on_claiming_instance",
		);
	});

	it("来源卡没有工作树也没有会话：只迁卡片，本机建卡不建工作树，激活后是普通卡", { timeout: 60_000 }, async () => {
		const h = await harness({ withoutSourceWorktree: true });
		const claimId = await h.startClaim();
		const activated = await h.waitForRecord(claimId, (record) => record.phase === "active", "激活");
		expect(activated.transferMode).toBe("card_only");
		expect(activated.manifest?.git).toBeNull();
		expect(activated.manifest?.blobs.map((blob) => blob.kind)).not.toContain("git_bundle");
		expect(activated.readbackEvidence).toMatchObject({ headCommit: null, indexTree: null, worktreeTree: null });
		expect(activated.sessionImport?.mainSessionContinuation).toBe("no_session");
		const target = await h.targetCard(activated);
		expect(target?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "claimed_from_peer_instance",
			phase: "active",
		});
		expect((await h.sourceCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({ phase: "released" });
	});
});

describe("认领服务：批量认领", () => {
	const additionalSourceTaskIds = ["clm02", "clm03", "clm04", "clm05"];
	const sharedSourceHistoryBytes = 400_000;
	const countRequests = (calls: string[]) => calls.filter((call) => call !== "getTaskCreationOrigin").length;

	it(
		"一次发起多张卡：受理一次往返，共享历史只传一次；与逐张认领相比传输字节与请求次数都显著更少",
		{ timeout: 120_000 },
		async () => {
			const oneByOne = await harness({ additionalSourceTaskIds, sharedSourceHistoryBytes });
			for (const taskId of oneByOne.sourceTaskIds) {
				const [claimId] = await oneByOne.startClaims([taskId]);
				if (!claimId) throw new Error("没有发起");
				await oneByOne.waitForRecord(claimId, (record) => record.phase === "active", `逐张激活 ${taskId}`);
			}
			const batched = await harness({ additionalSourceTaskIds, sharedSourceHistoryBytes });
			// 整项目：来源项目里可认领的卡就是这三张。
			const claimable = await batched.claim.listClaimableSourceTasks({
				sourcePeerInstanceId: SOURCE_PEER_INSTANCE_ID,
				sourceWorkspaceId: batched.sourceScope.workspaceId,
			});
			expect(claimable.tasks.map((entry) => entry.taskId).sort()).toEqual([...batched.sourceTaskIds].sort());
			const claimIds = await batched.startClaims(claimable.tasks.map((entry) => entry.taskId));
			expect(claimIds).toHaveLength(5);
			const records = await Promise.all(
				claimIds.map((claimId) =>
					batched.waitForRecord(claimId, (record) => record.phase === "active", "批量激活"),
				),
			);
			const batchIds = new Set(records.map((record) => record.batchId));
			expect(batchIds.size).toBe(1);
			expect([...batchIds][0]).not.toBeNull();
			// 同一个共享 bundle。
			expect(new Set(records.map((record) => record.manifest?.git?.bundleBlobSha256)).size).toBe(1);
			// 共享 bundle 只从来源下载一次（兄弟认领本机链接过来）。
			const sharedBundle = records[0]?.manifest?.blobs.find((blob) => blob.kind === "git_bundle");
			if (!sharedBundle) throw new Error("没有共享 bundle");
			expect(batched.transfer.materialBytesBySha.get(sharedBundle.sha256)).toBe(sharedBundle.byteLength);
			expect(batched.calls.filter((call) => call === "request")).toHaveLength(1);
			expect(batched.transfer.materialBytes).toBeLessThan(oneByOne.transfer.materialBytes * 0.4);
			expect(countRequests(batched.calls)).toBeLessThan(countRequests(oneByOne.calls) * 0.8);
			for (const record of records)
				expect((await batched.targetCard(record))?.card.taskPeerInstanceOwnershipTransfer).toMatchObject({
					role: "claimed_from_peer_instance",
					phase: "active",
				});
		},
	);
});

describe("认领服务：主会话 fallback 时的交接材料", () => {
	it("来源冻结时取最新一份计划与最后一条回复，认领方的主会话 fallback 时交给新会话", { timeout: 60_000 }, async () => {
		const h = await harness({
			seedSourceMainSession: true,
			collectTaskMainSessionHandoverMaterial: async () => ({
				taskTitle: "t",
				taskPrompt: "p",
				sourceTaskConversationSessionId: SOURCE_TASK_ID,
				sourceAgentId: "claude",
				sourceNativeConversationSessionId: null,
				workspacePath: "/a",
				currentWorkPhaseGoal: null,
				planReferences: [],
				embeddedPlanReferences: [
					{ text: "初稿计划", sourceReference: "r1", approvalStatus: "unconfirmed" },
					{ text: "修订后的计划", sourceReference: "r2", approvalStatus: "unconfirmed" },
				],
				transcriptReferences: [],
				lastAgentMessage: { text: "最后一条回复", sourceReference: "r3" },
				workspaceGitStatus: null,
				workspaceHeadCommit: null,
				missingMaterialDescriptions: [],
				userContextNotes: "",
			}),
		});
		const claimId = await h.startClaim();
		const activated = await h.waitForRecord(claimId, (record) => record.phase === "active", "激活");
		expect(activated.sessionImport?.mainSessionContinuation).toBe("fresh_session");
		expect(activated.sessionImport?.freshMainSessionHandover).toMatchObject({
			planText: "修订后的计划",
			lastAgentMessageText: "最后一条回复",
		});
	});
});

describe("认领服务：撤权与创始来源", () => {
	it(
		"撤权前发出、撤权后才返回的材料读取按清理代次丢弃：认领以来源拒绝访问结束，读来的内容一并清掉",
		{ timeout: 60_000 },
		async () => {
			const h = await harness();
			h.beforeCall.readMaterialBlob = () => notePeerKanbanInstanceAccessTokenRejected(SOURCE_PEER_INSTANCE_ID);
			const claimId = await h.startClaim();
			const discarded = await h.waitForRecord(claimId, (record) => record.phase === "discarded", "认领被丢弃");
			expect(discarded.outcome?.code).toBe("source_access_revoked_before_commit");
			expect(discarded.manifest).toBeNull();
			expect(discarded.sourceTaskTitle).toBeNull();
			expect(await h.targetCard(discarded)).toBeNull();
			expect(h.calls).not.toContain("commit");
		},
	);

	it("取材时读不到创始来源：激活后再读一次，读到了才写导入事件", { timeout: 60_000 }, async () => {
		let available = false;
		const h = await harness({
			creationOrigin: () => {
				if (!available) throw new Error("来源账本暂不可读");
				return {
					recordState: "not_recorded",
					notRecordedReason: "card_predates_relation_ledger_live_capture",
					unavailableReason: null,
					subjectKanbanBoardCard: null,
					createdAt: null,
					creator: null,
					creationKanbanInstance: null,
					derivationSource: null,
					derivationSourceConversationSession: null,
					creationOriginSource: null,
					migrationHistory: [],
					creationLedgerEventId: null,
				};
			},
		});
		h.faults.commit = "unreachable";
		const claimId = await h.startClaim();
		const fetched = await h.waitForRecord(claimId, (record) => record.phase === "commit_sent", "进入 commit_sent");
		expect(fetched.sourceTaskCreationOrigin).toMatchObject({
			readState: "unavailable",
			retryable: true,
			readAttemptCount: 1,
		});
		available = true;
		h.faults.commit = "online";
		const activated = await h.waitForRecord(
			claimId,
			(record) => record.phase === "active" && record.creationOriginImportEventRecordedAtEpochMs !== null,
			"激活并写导入事件",
		);
		expect(activated.sourceTaskCreationOrigin?.readState).toBe("read");
		expect(h.recordedCreationOriginImports).toEqual([claimId]);
	});
});
