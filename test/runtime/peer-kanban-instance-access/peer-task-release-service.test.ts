import { randomUUID } from "node:crypto";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import type * as NodeOs from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import { encodeClaudeProjectDirectoryName } from "../../../src/agent-session-history/bounded-agent-transcript-reader";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import type { PeerTaskReleaseStatus } from "../../../src/core/peer-task-claim-protocol-contract";
import type { PeerKanbanInstanceRequestOrigin } from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import type { TaskContinuationOnOtherKanbanInstanceAfterPeerTaskRelease } from "../../../src/inter-work-unit-relation-ledger/task-continued-on-other-kanban-instance-after-peer-task-release-event-recording";
import { issuePeerKanbanInstanceAccessGrant } from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import * as releaseMaterials from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-material-store";
import {
	createPeerTaskReleaseService,
	stripCredentialsFromRemoteUrl,
} from "../../../src/peer-kanban-instance-access/peer-task-release/peer-task-release-service";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { mutateWorkspacePromptLibrary } from "../../../src/state/prompt-library-store";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../../../src/state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
} from "../../../src/state/workspace-state";
import { getWorkspaceTaskExecutionFenceRegistry } from "../../../src/state/workspace-task-execution-fence-registries";
import {
	type TaskClosureOperation,
	taskClosureOperationDirectory,
	writeTaskClosureOperation,
} from "../../../src/task-closure/task-closure-operation-store";
import {
	canVerifyAgainstFrozenWorktreeIndex,
	computeGitWorkingStateTrees,
} from "../../../src/workspace/git-working-state-transfer";
import { ensureTaskWorktreeIfDoesntExist } from "../../../src/workspace/task-worktree";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

// 文件内核锁的目录按操作系统账号定位（不跟 HOME）：测试里定向到隔离 HOME，不在真实账号的锁目录留下数据库。
vi.mock("node:os", async (importOriginal) => {
	const original = await importOriginal<typeof NodeOs>();
	return { ...original, userInfo: () => ({ ...original.userInfo(), homedir: original.homedir() }) };
});

afterEach(() => {
	vi.unstubAllEnvs();
});

function originOf(grantId: string, originPersistentKanbanInstanceId = "bbbbbbbbbbbb"): PeerKanbanInstanceRequestOrigin {
	return {
		originPersistentKanbanInstanceId,
		originKanbanInstanceDisplayName: "M2",
		peerKanbanInstanceAccessGrantId: grantId,
		actorAsResolvedByOriginKanbanInstance: null,
	};
}

async function scenario(
	options: {
		leaseDurationMs?: number;
		seedTransfer?: RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"];
		withoutWorktree?: boolean;
		cardOverrides?: Partial<RuntimeBoardCard>;
		maximumTransferBytes?: number;
	} = {},
) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
	const repository = fixture.createNonBareRepository({
		repositoryDirectoryName: "release-fixture-project",
		initialBranchName: "main",
	});
	await writeFile(join(repository.repositoryPath, "initial.txt"), "迁出服务回归\n");
	repository.commitAllRepositoryFilesAtDate({
		message: "建立隔离仓库",
		authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
	});
	await loadWorkspaceState(repository.repositoryPath);
	const context = await loadWorkspaceContext(repository.repositoryPath);
	const scope = { workspaceId: context.workspaceId, workspacePath: repository.repositoryPath };
	await updatePeerKanbanInstanceAccessLocalSettings({ releasesTasksToPeerInstances: true });
	const taskId = "rel01";
	const createdAt = 1_000;
	const card: RuntimeBoardCard = {
		id: taskId,
		title: "要迁出的任务",
		prompt: "正文",
		startInPlanMode: false,
		baseRef: "main",
		createdAt,
		updatedAt: createdAt,
		...(options.seedTransfer ? { taskPeerInstanceOwnershipTransfer: options.seedTransfer } : {}),
		...options.cardOverrides,
	};
	await mutateWorkspaceState(
		repository.repositoryPath,
		buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed", "test"),
		(state) => ({
			board: {
				...state.board,
				columns: state.board.columns.map((column) =>
					column.id === "in_progress" ? { ...column, cards: [card, ...column.cards] } : column,
				),
			},
			value: undefined,
		}),
	);
	let worktreePath = "";
	if (!options.withoutWorktree) {
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: repository.repositoryPath,
			taskId,
			baseRef: "main",
		});
		if (!ensured.ok) throw new Error(ensured.error);
		worktreePath = ensured.path;
		await writeFile(join(worktreePath, "initial.txt"), "冻结前改过\n");
		await writeFile(join(worktreePath, "untracked.txt"), "未跟踪\n");
	}
	let nowEpochMs = 10_000;
	// M9：「由另一实例接续」的账本事件不进真实账本，记在这里，由用例决定何时报「已写进账本」。
	const continuationRecordings: Array<{
		input: TaskContinuationOnOtherKanbanInstanceAfterPeerTaskRelease;
		onRecorded: () => Promise<void>;
	}> = [];
	const createService = () =>
		createPeerTaskReleaseService({
			listTaskSessionSummariesLiveInRuntimeProcessMemory: () => [],
			stopTaskConversationSession: async () => ({ error: null }),
			resolveWorkspacePathById: async () => repository.repositoryPath,
			broadcastRuntimeWorkspaceStateUpdated: () => undefined,
			warn: () => undefined,
			freezePollIntervalMs: 10,
			now: () => nowEpochMs,
			recordTaskContinuationOnOtherKanbanInstance: (input, onRecorded) => {
				continuationRecordings.push({ input, onRecorded });
			},
			...(options.leaseDurationMs ? { leaseDurationMs: options.leaseDurationMs } : {}),
			...(options.maximumTransferBytes ? { maximumTransferBytes: options.maximumTransferBytes } : {}),
		});
	const service = createService();
	const sourceTask = { workspaceId: scope.workspaceId, taskId, taskIncarnationCreatedAtEpochMs: createdAt };
	const readCard = async () =>
		(await loadWorkspaceBoardById(scope.workspaceId)).columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === taskId);
	const waitForPhase = async (grantId: string, claimId: string, phase: string) => {
		for (let attempt = 0; attempt < 500; attempt += 1) {
			const status = (await service.getStatus(scope, originOf(grantId), [claimId])).releases[0];
			if (status?.found && status.phase === phase) return status;
			await new Promise((resolveWait) => setTimeout(resolveWait, 20));
		}
		throw new Error(`等不到阶段 ${phase}`);
	};
	const evidenceOf = (status: PeerTaskReleaseStatus) => {
		if (!status.found || !status.manifest || !status.manifestSha256) throw new Error("没有清单");
		return {
			manifestSha256: status.manifestSha256,
			headCommit: status.manifest.git?.headCommit ?? null,
			indexTree: status.manifest.git?.indexTree ?? null,
			worktreeTree: status.manifest.git?.worktreeTree ?? null,
			verifiedBlobSha256s: status.manifest.blobs.map((blob) => blob.sha256),
		};
	};
	return {
		scope,
		service,
		createService,
		continuationRecordings,
		sourceTask,
		worktreePath,
		repository,
		repositoryPath: repository.repositoryPath,
		isolatedHomeDirectoryPath: fixture.isolatedHomeDirectoryPath,
		readCard,
		waitForPhase,
		evidenceOf,
		advanceClock: (ms: number) => {
			nowEpochMs += ms;
		},
	};
}

describe("去掉 origin URL 里的凭据", () => {
	it("http(s) 去掉用户名与口令，ssh 只去口令、保留登录账号，scp 形式原样", () => {
		expect(stripCredentialsFromRemoteUrl("https://token@github.com/org/repo.git")).toBe(
			"https://github.com/org/repo.git",
		);
		expect(stripCredentialsFromRemoteUrl("https://user:secret@example.com/repo")).toBe("https://example.com/repo");
		expect(stripCredentialsFromRemoteUrl("ssh://git@github.com/org/repo.git")).toBe(
			"ssh://git@github.com/org/repo.git",
		);
		expect(stripCredentialsFromRemoteUrl("ssh://git:secret@host:2222/repo.git")).toBe("ssh://git@host:2222/repo.git");
		expect(stripCredentialsFromRemoteUrl("git@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
	});
});

describe("所属实例的迁出服务", { timeout: 60_000 }, () => {
	it("受理即设围栏、冻结出材料；按 claimId 幂等；同一张卡跨 grant 只允许一条进行中的迁出", async () => {
		const { scope, service, sourceTask, readCard, waitForPhase } = await scenario();
		const claimId = randomUUID();
		const item = { claimId, sourceTask, busyStrategy: "interrupt" as const };
		const accepted = await service.request(scope, originOf("grant-1"), {
			items: [item],
			prerequisiteHaveCommits: [],
		});
		expect(accepted.results[0]?.outcome).toBe("accepted");
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({
			role: "releasing_to_peer_instance",
			claimId,
		});
		expect(
			getWorkspaceTaskExecutionFenceRegistry(scope.workspaceId).readTaskExecutionFence(sourceTask.taskId),
		).not.toBeNull();
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		// 工作树建立时记下的 commit provenance 作为附属存储一起带上。
		expect(frozen.found && frozen.manifest?.blobs.map((blob) => [blob.kind, blob.label ?? null])).toEqual([
			["git_bundle", null],
			["task_card_snapshot", null],
			["task_session_summaries", null],
			["side_store_snapshot", "task_commit_integration_provenance"],
		]);
		// 应答丢失后原样重发：拿到同一条记录。
		const replayed = await service.request(scope, originOf("grant-1"), {
			items: [item],
			prerequisiteHaveCommits: [],
		});
		expect(replayed.results[0]).toMatchObject({ outcome: "accepted", status: { phase: "frozen" } });
		// 同一 claimId 换一张卡：冲突。
		const reused = await service.request(scope, originOf("grant-1"), {
			items: [{ ...item, sourceTask: { ...sourceTask, taskId: "other" } }],
			prerequisiteHaveCommits: [],
		});
		expect(reused.results[0]).toMatchObject({
			outcome: "rejected",
			rejectionCode: "claim_id_reused_with_different_request",
		});
		// 另一个 grant 来抢同一张卡：拒绝。
		const competing = await service.request(scope, originOf("grant-2"), {
			items: [{ claimId: randomUUID(), sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		expect(competing.results[0]).toMatchObject({
			outcome: "rejected",
			rejectionCode: "task_already_releasing_under_another_claim",
		});
		// 别的实例（另一个 grant）读不到这条记录的状态，也取消不了它（返回 not_found，不是 aborted）。
		expect((await service.getStatus(scope, originOf("grant-3", "cccccccccccc"), [claimId])).releases[0]).toEqual({
			found: false,
			claimId,
		});
		expect(await service.cancelFromClaimingInstance(scope, originOf("grant-3", "cccccccccccc"), claimId)).toEqual({
			outcome: "not_found",
			status: { found: false, claimId },
		});
		// 同一台来访实例重新配对后拿到新 grant：对账类调用按持久实例 ID 找回旧 grant 名下的记录。
		expect((await service.getStatus(scope, originOf("grant-2"), [claimId])).releases[0]).toMatchObject({
			found: true,
			phase: "frozen",
		});
		// claimId 在本实例上全局唯一：换一个 grant 复用它来认领别的卡，拒绝。
		const reusedAcrossGrants = await service.request(scope, originOf("grant-3", "cccccccccccc"), {
			items: [{ claimId, sourceTask: { ...sourceTask, taskId: "other" }, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		expect(reusedAcrossGrants.results[0]).toMatchObject({
			outcome: "rejected",
			rejectionCode: "claim_id_reused_with_different_request",
		});
		await service.close();
	});

	it("开关只管新请求：关掉之后已受理的认领重放仍拿得到原结果，新认领被拒", async () => {
		const { scope, service, sourceTask } = await scenario();
		const item = { claimId: randomUUID(), sourceTask, busyStrategy: "interrupt" as const };
		await service.request(scope, originOf("grant-1"), { items: [item], prerequisiteHaveCommits: [] });
		await updatePeerKanbanInstanceAccessLocalSettings({ releasesTasksToPeerInstances: false });
		const replayed = await service.request(scope, originOf("grant-1"), {
			items: [item],
			prerequisiteHaveCommits: [],
		});
		expect(replayed.results[0]?.outcome).toBe("accepted");
		const fresh = await service.request(scope, originOf("grant-1"), {
			items: [{ ...item, claimId: randomUUID() }],
			prerequisiteHaveCommits: [],
		});
		expect(fresh.results[0]).toMatchObject({
			outcome: "rejected",
			rejectionCode: "releasing_disabled_on_owning_instance",
		});
		await service.close();
	});

	it("提交：回读证据不符被拒；相符则写 released、卡变为已迁出；重发结果相同；released 之后不可取消", async () => {
		const { scope, service, sourceTask, worktreePath, readCard, waitForPhase, evidenceOf } = await scenario();
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		const evidence = evidenceOf(frozen);
		// 冻结时留下了 W 的 index，提交时的停写核验按 stat 走快速路径（不通读整个工作树）。
		expect(
			await canVerifyAgainstFrozenWorktreeIndex({
				worktreePath,
				frozenWorktreeIndexPath: releaseMaterials.peerTaskReleaseFrozenWorktreeIndexPathFor(claimId),
				expectedWorktreeTree: evidence.worktreeTree ?? "",
			}),
		).toBe(true);
		const claimedTaskOnPeerInstance = { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 };
		const wrong = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: { ...evidence, worktreeTree: evidence.indexTree },
			claimedTaskOnPeerInstance,
		});
		expect(wrong.outcome).toBe("rejected");
		const released = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidence,
			claimedTaskOnPeerInstance,
		});
		expect(released.outcome, released.message ?? "").toBe("released");
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({
			phase: "released",
			claimedTaskOnPeerInstance,
		});
		const again = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidence,
			claimedTaskOnPeerInstance,
		});
		expect(again.outcome).toBe("released");
		expect((await service.cancelAsOwningUser(scope, claimId)).outcome).toBe("already_released");
		await service.close();
	});

	it("released 之后记「由另一实例接续」：指向认领方的卡，写进账本后打标记；没写上的由重发 commit、认领方确认与启动恢复补记", async () => {
		const { scope, service, createService, continuationRecordings, sourceTask, waitForPhase, evidenceOf } =
			await scenario();
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		const evidence = evidenceOf(await waitForPhase("grant-1", claimId, "frozen"));
		expect(continuationRecordings).toHaveLength(0);
		const claimedTaskOnPeerInstance = { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 };
		expect(
			(
				await service.commit(scope, originOf("grant-1"), {
					claimId,
					readbackEvidence: evidence,
					claimedTaskOnPeerInstance,
				})
			).outcome,
		).toBe("released");
		expect(continuationRecordings.map((recording) => recording.input)).toEqual([
			{
				grantId: "grant-1",
				peerTaskClaimId: claimId,
				subjectKanbanBoardCard: { workUnitType: "kanban_board_card", ...sourceTask },
				continuingPersistentKanbanInstanceId: "bbbbbbbbbbbb",
				continuingKanbanInstanceDisplayName: "M2",
				continuedAsTaskOnContinuingKanbanInstance: claimedTaskOnPeerInstance,
				releasedAtEpochMs: 10_000,
			},
		]);
		// 账本还没确认写上：重发 commit 拿到同样的 released，也补记一次（账本按幂等键去重）。
		await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidence,
			claimedTaskOnPeerInstance,
		});
		expect(continuationRecordings).toHaveLength(2);
		// 认领方确认时同样补记。
		await service.acknowledge(scope, originOf("grant-1"), claimId);
		expect(continuationRecordings).toHaveLength(3);
		await service.close();
		// 启动恢复再写一次；打上标记之后，重发 commit、再次确认、启动恢复都不再写。
		const restarted = createService();
		await restarted.recoverPending();
		expect(continuationRecordings).toHaveLength(4);
		await continuationRecordings[3]?.onRecorded();
		await restarted.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidence,
			claimedTaskOnPeerInstance,
		});
		await restarted.acknowledge(scope, originOf("grant-1"), claimId);
		await restarted.close();
		const restartedAgain = createService();
		await restartedAgain.recoverPending();
		expect(continuationRecordings).toHaveLength(4);
		await restartedAgain.close();
	});

	it.each(["启动恢复", "最终确认"])("%s遇到旧版冻结的自动评审卡时解除围栏，允许重新认领", async (stage) => {
		const { scope, service, sourceTask, readCard, waitForPhase, evidenceOf } = await scenario({
			withoutWorktree: true,
		});
		const { grant } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "operate",
		});
		const origin = originOf(grant.grantId);
		const freeze = async (claimId: string) => {
			await service.request(scope, origin, {
				items: [{ claimId, sourceTask, busyStrategy: "interrupt", transferMode: "card_only" }],
				prerequisiteHaveCommits: [],
			});
			return waitForPhase(grant.grantId, claimId, "frozen");
		};
		const claimId = randomUUID();
		// 在生成清单之前模拟旧版本写入，保留真实材料摘要和回读证据。
		const write = releaseMaterials.writePeerTaskReleaseMaterialBuffer;
		const legacy = vi
			.spyOn(releaseMaterials, "writePeerTaskReleaseMaterialBuffer")
			.mockImplementation((id, bytes) => {
				if (id !== claimId || !bytes.toString("utf8").startsWith('{"boardColumnId":')) return write(id, bytes);
				const snapshot = JSON.parse(bytes.toString("utf8"));
				snapshot.card.autoReviewEnabled = true;
				return write(id, Buffer.from(JSON.stringify(snapshot)));
			});
		const frozen = await freeze(claimId).finally(() => legacy.mockRestore());
		const claimedTaskOnPeerInstance = { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 };
		if (stage === "启动恢复") {
			// 入口可能早于异步恢复开放。此时既不能下载分块，也不能拿到用于流式下载的文件。
			const blob = frozen.manifest?.blobs.find((item) => item.kind === "task_card_snapshot");
			if (!blob) throw new Error("没有卡片快照");
			const input = { claimId, blobSha256: blob.sha256 };
			await expect(service.readMaterialBlob(scope, origin, { ...input, offset: 1, length: 128 })).rejects.toThrow(
				"自动评审",
			);
			await expect(service.resolveMaterialBlobForStream(scope, origin, input)).rejects.toThrow("自动评审");
			await service.recoverPending();
			expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		}
		const response = await service.commit(scope, origin, {
			claimId,
			readbackEvidence: evidenceOf(frozen),
			claimedTaskOnPeerInstance,
		});
		expect(response).toMatchObject({ outcome: "aborted", message: expect.stringMatching(/自动评审.*请重新认领/) });
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		expect(
			getWorkspaceTaskExecutionFenceRegistry(scope.workspaceId).readTaskExecutionFence(sourceTask.taskId),
		).toBeNull();
		const retry = randomUUID();
		const retryFrozen = await freeze(retry);
		const card = retryFrozen.manifest?.blobs.find((item) => item.kind === "task_card_snapshot");
		if (!card) throw new Error("没有重新冻结的卡片快照");
		const request = { claimId: retry, blobSha256: card.sha256 };
		const chunk = await service.readMaterialBlob(scope, origin, { ...request, offset: 0, length: card.byteLength });
		expect(JSON.parse(Buffer.from(chunk.dataBase64, "base64").toString("utf8")).card).not.toHaveProperty(
			"autoReviewEnabled",
		);
		await expect(service.resolveMaterialBlobForStream(scope, origin, request)).resolves.toMatchObject({
			byteLength: card.byteLength,
		});
		const retried = await service.commit(scope, origin, {
			claimId: retry,
			readbackEvidence: evidenceOf(retryFrozen),
			claimedTaskOnPeerInstance,
		});
		expect(retried.outcome).toBe("released");
		await service.close();
	});

	it("冻结快照丢失时不能跳过退役开关核对，也不能让来源卡一直被占用", async () => {
		const { scope, service, sourceTask, readCard, waitForPhase, evidenceOf } = await scenario({
			withoutWorktree: true,
		});
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt", transferMode: "card_only" }],
			prerequisiteHaveCommits: [],
		});
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		await releaseMaterials.removePeerTaskReleaseMaterial(claimId);
		const response = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidenceOf(frozen),
			claimedTaskOnPeerInstance: { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 },
		});
		expect(response).toMatchObject({
			outcome: "aborted",
			message: expect.stringContaining("无法核对冻结的卡片快照"),
		});
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		await service.close();
	});

	it("冻结之后来源工作树被改动：提交时中止并解除围栏", async () => {
		const { scope, service, sourceTask, worktreePath, readCard, waitForPhase, evidenceOf } = await scenario();
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		await writeFile(join(worktreePath, "untracked.txt"), "冻结后又改了\n");
		const response = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidenceOf(frozen),
			claimedTaskOnPeerInstance: { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 },
		});
		expect(response.outcome).toBe("aborted");
		expect(response.status).toMatchObject({ phase: "aborted", abortReason: "source_changed_after_freeze" });
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		expect(
			getWorkspaceTaskExecutionFenceRegistry(scope.workspaceId).readTaskExecutionFence(sourceTask.taskId),
		).toBeNull();
		await service.close();
	});

	it("冻结之后在来源上改了这张卡的附属存储（例如任务 prompt）：提交时中止，提示重新认领", async () => {
		const { scope, service, sourceTask, readCard, waitForPhase, evidenceOf } = await scenario();
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		await mutateWorkspacePromptLibrary(scope.workspaceId, {
			kind: "upsert_prompt",
			promptId: randomUUID(),
			text: "冻结之后写的草稿",
			scope: "task",
			taskId: sourceTask.taskId,
		});
		const response = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidenceOf(frozen),
			claimedTaskOnPeerInstance: { workspaceId: "target", taskId: "tgt01", taskIncarnationCreatedAtEpochMs: 5 },
		});
		expect(response.outcome).toBe("aborted");
		expect(response.status).toMatchObject({ phase: "aborted", abortReason: "source_changed_after_freeze" });
		expect(response.message).toContain("prompts");
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		await service.close();
	});

	it("所属用户在提交之前取消，或认领方超过租约没来：中止并解除围栏", async () => {
		const first = await scenario({ leaseDurationMs: 1_000 });
		const cancelledClaimId = randomUUID();
		await first.service.request(first.scope, originOf("grant-1"), {
			items: [{ claimId: cancelledClaimId, sourceTask: first.sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		await first.waitForPhase("grant-1", cancelledClaimId, "frozen");
		const cancelled = await first.service.cancelAsOwningUser(first.scope, cancelledClaimId);
		expect(cancelled).toMatchObject({ outcome: "aborted", status: { abortReason: "cancelled_by_owning_user" } });
		expect((await first.readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();

		const leasedClaimId = randomUUID();
		await first.service.request(first.scope, originOf("grant-1"), {
			items: [{ claimId: leasedClaimId, sourceTask: first.sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		await first.waitForPhase("grant-1", leasedClaimId, "frozen");
		first.advanceClock(5_000);
		await first.service.sweepExpiredLeases();
		const expired = (await first.service.getStatus(first.scope, originOf("grant-1"), [leasedClaimId])).releases[0];
		expect(expired).toMatchObject({ phase: "aborted", abortReason: "lease_expired" });
		expect((await first.readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		await first.service.close();
	});

	it("认领进来并已激活的卡可以再次迁出（A→B→A、B→C）", async () => {
		const previousClaimId = randomUUID();
		const { scope, service, sourceTask, readCard, waitForPhase } = await scenario({
			seedTransfer: {
				role: "claimed_from_peer_instance",
				claimId: previousClaimId,
				sourcePeerInstance: { persistentKanbanInstanceId: "dddddddddddd", displayName: "M3" },
				sourceTask: { workspaceId: "elsewhere", taskId: "src01", taskIncarnationCreatedAtEpochMs: 1 },
				phase: "active",
				claimInitiator: { initiatorKind: "web_ui_user" },
				lastChangedAtEpochMs: 1,
			},
		});
		const claimId = randomUUID();
		const response = await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		expect(response.results[0]).toMatchObject({ outcome: "accepted" });
		await waitForPhase("grant-1", claimId, "frozen");
		// 记录先写 frozen、随后写卡：等卡跟上。
		await vi.waitFor(async () =>
			expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({
				role: "releasing_to_peer_instance",
				claimId,
				phase: "frozen",
			}),
		);
		await service.close();
	});

	it("还没有工作树的卡：预检报可以只迁卡片；认领方不声明只迁卡片时照旧拒绝、不设围栏", async () => {
		const { scope, service, sourceTask, readCard } = await scenario({ withoutWorktree: true });
		const preview = await service.preview(scope, { taskIds: [sourceTask.taskId], prerequisiteHaveCommits: [] });
		expect(preview.cardOnlyTransferSupported).toBe(true);
		expect(preview.tasks[0]).toMatchObject({ transferMode: "card_only", blockers: [] });
		const response = await service.request(scope, originOf("grant-1"), {
			items: [{ claimId: randomUUID(), sourceTask, busyStrategy: "interrupt" }],
			prerequisiteHaveCommits: [],
		});
		expect(response.results[0]).toMatchObject({ outcome: "rejected", rejectionCode: "blocked" });
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		await service.close();
	});

	it("只迁卡片：冻结的清单没有 Git，证据 Git 三项为 null 才能提交；冻结之后有了工作树就中止", async () => {
		const { scope, service, sourceTask, readCard, waitForPhase, evidenceOf } = await scenario({
			withoutWorktree: true,
		});
		const claimId = randomUUID();
		const response = await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt", transferMode: "card_only" }],
			prerequisiteHaveCommits: [],
		});
		expect(response.results[0]).toMatchObject({ outcome: "accepted" });
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		if (!frozen.found || !frozen.manifest) throw new Error("没有清单");
		expect(frozen.manifest.git).toBeNull();
		expect(frozen.manifest.blobs.map((blob) => blob.kind)).toContain("task_card_snapshot");
		expect(frozen.manifest.blobs.map((blob) => blob.kind)).not.toContain("git_bundle");
		const evidence = evidenceOf(frozen);
		expect(evidence).toMatchObject({ headCommit: null, indexTree: null, worktreeTree: null });
		const committed = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidence,
			claimedTaskOnPeerInstance: {
				workspaceId: "ws-b",
				taskId: sourceTask.taskId,
				taskIncarnationCreatedAtEpochMs: 9,
			},
		});
		expect(committed.outcome).toBe("released");
		expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toMatchObject({ phase: "released" });
		await service.close();
	});

	it("没有工作树、但带预置会话种子的卡不能只迁卡片（种子绑在本机，迁过去会丢）", async () => {
		const { scope, service, sourceTask } = await scenario({
			withoutWorktree: true,
			cardOverrides: {
				taskAgentSessionInitialization: {
					sourceAgentId: "claude",
					sourceSessionId: "11111111-2222-4333-8444-555555555555",
					sourceSessionReuseMode: "resume_existing_session",
				},
			},
		});
		const preview = await service.preview(scope, { taskIds: [sourceTask.taskId], prerequisiteHaveCommits: [] });
		expect(preview.tasks[0]?.transferMode).toBeUndefined();
		expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).toContain("task_worktree_missing");
		await service.close();
	});

	it("只迁卡片：冻结之后卡被启动、有了工作树，提交时按来源被改动中止", async () => {
		const { scope, service, sourceTask, waitForPhase, evidenceOf, repositoryPath } = await scenario({
			withoutWorktree: true,
		});
		const claimId = randomUUID();
		await service.request(scope, originOf("grant-1"), {
			items: [{ claimId, sourceTask, busyStrategy: "interrupt", transferMode: "card_only" }],
			prerequisiteHaveCommits: [],
		});
		const frozen = await waitForPhase("grant-1", claimId, "frozen");
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: repositoryPath,
			taskId: sourceTask.taskId,
			baseRef: "main",
		});
		if (!ensured.ok) throw new Error(ensured.error);
		const committed = await service.commit(scope, originOf("grant-1"), {
			claimId,
			readbackEvidence: evidenceOf(frozen),
			claimedTaskOnPeerInstance: {
				workspaceId: "ws-b",
				taskId: sourceTask.taskId,
				taskIncarnationCreatedAtEpochMs: 9,
			},
		});
		expect(committed.outcome).toBe("aborted");
		await service.close();
	});

	it("共同提交预检在 partial clone / promisor 配置下仅采纳本地已有 commit，不触发远端 fetch，且全 card_only 短路跳过", async () => {
		const withWt = await scenario();
		const head = withWt.repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const tree = withWt.repository.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();
		// 配置指向夹具目录内非 git 空目录的 promisor partial clone，证明 GIT_NO_LAZY_FETCH=1 阻止缺失 SHA 触发远端拉取
		const brokenPromisorPath = join(withWt.repositoryPath, "..", "broken-promisor-dir");
		await mkdir(brokenPromisorPath, { recursive: true });
		withWt.repository.runGit(["config", "extensions.partialClone", "origin"]);
		withWt.repository.runGit(["remote", "add", "origin", brokenPromisorPath]);
		withWt.repository.runGit(["config", "remote.origin.promisor", "true"]);
		withWt.repository.runGit(["config", "remote.origin.partialclonefilter", "blob:none"]);
		try {
			const preview = await withWt.service.preview(withWt.scope, {
				taskIds: [withWt.sourceTask.taskId],
				prerequisiteHaveCommits: ["0".repeat(head.length), head, tree],
			});
			expect(preview.repository.recognizedPrerequisiteHaveCommits).toEqual([head]);
			expect(preview.binaryMaterialStreamSupported).toBe(true);
			expect(preview.compressedPortableArchiveSupported).toBe(true);
			expect(preview.claudePlansSideStoreSupported).toBe(true);
		} finally {
			await withWt.service.close();
		}

		// 全 card_only 批次短路跳过 Git have 探测
		const cardOnly = await scenario({ withoutWorktree: true });
		const cardOnlyHead = cardOnly.repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
		try {
			const preview = await cardOnly.service.preview(cardOnly.scope, {
				taskIds: [cardOnly.sourceTask.taskId],
				prerequisiteHaveCommits: [cardOnlyHead, "0".repeat(cardOnlyHead.length)],
			});
			expect(preview.tasks[0]).toMatchObject({ transferMode: "card_only", blockers: [] });
			expect(preview.repository.recognizedPrerequisiteHaveCommits).toEqual([]);
		} finally {
			await cardOnly.service.close();
		}
	});

	it("F9e：冻结之后修改引用的外部 ~/.claude/plans 文件时，commit 停写复核必须识别变化并中止迁出", async () => {
		const s = await scenario();
		try {
			const claudeConfigDir = join(s.isolatedHomeDirectoryPath, ".claude");
			const claudePlansDir = join(claudeConfigDir, "plans");
			vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);
			await mkdir(claudePlansDir, { recursive: true });
			const externalPlanPath = join(claudePlansDir, "frozen-plan-check.md");
			await writeFile(externalPlanPath, "# Plan Version Before Freeze\n");

			const wt = await ensureTaskWorktreeIfDoesntExist({
				cwd: s.repositoryPath,
				taskId: s.sourceTask.taskId,
				baseRef: "main",
			});
			if (!wt.ok) throw new Error(wt.error);
			const nativeSessionId = randomUUID();
			const projectDir = join(
				claudeConfigDir,
				"projects",
				encodeClaudeProjectDirectoryName(await realpath(wt.path)),
			);
			await mkdir(projectDir, { recursive: true });
			const transcriptPath = join(projectDir, `${nativeSessionId}.jsonl`);
			await writeFile(
				transcriptPath,
				`${JSON.stringify({
					type: "assistant",
					message: {
						content: [{ type: "tool_use", name: "ExitPlanMode", input: { file_path: externalPlanPath } }],
					},
				})}\n`,
			);
			await mutateWorkspaceState(
				s.repositoryPath,
				buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_plan_session", "test"),
				(state) => ({
					board: state.board,
					sessions: {
						...state.sessions,
						[s.sourceTask.taskId]: {
							taskId: s.sourceTask.taskId,
							state: "awaiting_review",
							mode: null,
							agentId: "claude",
							workspacePath: wt.path,
							pid: null,
							startedAt: 1,
							updatedAt: 2,
							lastOutputAt: 2,
							interruptionEvidence: {
								kind: "routing_failed",
								observedAtMs: 2,
								runtimeSessionIncarnationId: null,
								turnSequence: 0,
							},
							reviewReason: "exit",
							exitCode: 0,
							lastHookAt: 2,
							latestHookActivity: null,
							turnOwner: "user",
							liveness: "exited",
							userTurnKind: "review",
							agentNativeConversationSessionIdentity: {
								sourceAgentId: "claude",
								nativeSessionId,
								transcriptPath,
								observedAt: 2,
							},
						} as RuntimeTaskSessionSummary,
					},
					value: undefined,
				}),
			);

			const claimId = randomUUID();
			await s.service.request(s.scope, originOf("grant-1"), {
				items: [
					{
						claimId,
						sourceTask: s.sourceTask,
						busyStrategy: "interrupt",
						acceptedPortableArchiveEncodings: ["gzip", "identity"],
					},
				],
				prerequisiteHaveCommits: [],
			});
			const frozen = await s.waitForPhase("grant-1", claimId, "frozen");
			expect(frozen.manifest?.blobs.some((b) => b.label === "task_plans_and_claude_plans")).toBe(true);
			const blob = frozen.manifest?.blobs.find((item) => item.kind === "task_session_summaries");
			if (!blob) throw new Error("缺少会话材料");
			const chunk = await s.service.readMaterialBlob(s.scope, originOf("grant-1"), {
				claimId,
				blobSha256: blob.sha256,
				offset: 0,
				length: blob.byteLength,
			});
			expect(JSON.parse(Buffer.from(chunk.dataBase64, "base64").toString("utf8"))).toContainEqual(
				expect.objectContaining({
					interruptionEvidence: expect.objectContaining({ kind: "unknown", observedAtMs: 2 }),
				}),
			);

			// 冻结后修改外部 ~/.claude/plans 文件 → commit 必须识别并中止，不能拿旧版本落定迁出
			await writeFile(externalPlanPath, "# Plan Modified After Freeze!\n");
			const committed = await s.service.commit(s.scope, originOf("grant-1"), {
				claimId,
				readbackEvidence: s.evidenceOf(frozen),
				claimedTaskOnPeerInstance: {
					workspaceId: "ws-b",
					taskId: s.sourceTask.taskId,
					taskIncarnationCreatedAtEpochMs: 99,
				},
			});
			expect(committed.outcome).toBe("aborted");
			expect(committed.message).toContain("任务 Plan 文件");
		} finally {
			await s.service.close();
		}
	});

	it("FR5：接近传输预算上限时，未改动的多份 Plan 在冻结与提交复核使用同一剩余预算，不会误判为冻结后修改", async () => {
		// 用紧贴 bundle + 单份 plan 的传输预算（排除第二份 plan），验证未改动时 commit 仍正常通过
		const s = await scenario({ maximumTransferBytes: 35_000 });
		try {
			const claudeConfigDir = join(s.isolatedHomeDirectoryPath, ".claude");
			const claudePlansDir = join(claudeConfigDir, "plans");
			vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);
			await mkdir(claudePlansDir, { recursive: true });
			const plan1Path = join(claudePlansDir, "budget-plan-1.md");
			const plan2Path = join(claudePlansDir, "budget-plan-2.md");
			await writeFile(plan1Path, `# Plan One\n${"a".repeat(20_000)}\n`);
			await writeFile(plan2Path, `# Plan Two\n${"b".repeat(20_000)}\n`);

			const nativeSessionId = randomUUID();
			const projectDir = join(
				claudeConfigDir,
				"projects",
				encodeClaudeProjectDirectoryName(await realpath(s.worktreePath)),
			);
			await mkdir(projectDir, { recursive: true });
			const transcriptPath = join(projectDir, `${nativeSessionId}.jsonl`);
			await writeFile(
				transcriptPath,
				`${JSON.stringify({
					type: "assistant",
					message: { content: `计划 \`${plan1Path}\` 与 \`${plan2Path}\`` },
				})}\n`,
			);
			await mutateWorkspaceState(
				s.scope.workspacePath,
				buildTaskMutationIntentForKanbanRuntimeSystemComponent("peer_task_release_fr5_test", "test"),
				(current) => ({
					board: current.board,
					sessions: {
						...current.sessions,
						[s.sourceTask.taskId]: {
							taskId: s.sourceTask.taskId,
							workspacePath: s.worktreePath,
							agentId: "claude",
							state: "awaiting_review",
							pid: null,
							startedAt: 1,
							updatedAt: 2,
							lastOutputAt: 2,
							reviewReason: "exit",
							exitCode: 0,
							lastHookAt: 2,
							latestHookActivity: null,
							turnOwner: "user",
							liveness: "exited",
							userTurnKind: "review",
							agentNativeConversationSessionIdentity: {
								sourceAgentId: "claude",
								nativeSessionId,
								transcriptPath,
								observedAt: 2,
							},
						} as RuntimeTaskSessionSummary,
					},
					value: undefined,
				}),
			);

			const claimId = randomUUID();
			await s.service.request(s.scope, originOf("grant-1"), {
				items: [
					{
						claimId,
						sourceTask: s.sourceTask,
						busyStrategy: "interrupt",
						acceptedPortableArchiveEncodings: ["gzip", "identity"],
					},
				],
				prerequisiteHaveCommits: [],
			});
			const frozen = await s.waitForPhase("grant-1", claimId, "frozen");
			expect(frozen.manifest?.blobs.some((b) => b.label === "task_plans_and_claude_plans")).toBe(true);
			const committed = await s.service.commit(s.scope, originOf("grant-1"), {
				claimId,
				readbackEvidence: s.evidenceOf(frozen),
				claimedTaskOnPeerInstance: {
					workspaceId: "ws-b",
					taskId: s.sourceTask.taskId,
					taskIncarnationCreatedAtEpochMs: 99,
				},
			});
			expect(committed.outcome).toBe("released");
		} finally {
			await s.service.close();
		}
	});

	const buildClosureOperationFixture = (
		s: Awaited<ReturnType<typeof scenario>>,
		options: {
			closureRequestId?: string;
			progressPhase: TaskClosureOperation["progress"]["phase"];
			reopeningPhase?: NonNullable<TaskClosureOperation["reopening"]>["phase"];
		},
	): TaskClosureOperation => {
		const closureRequestId = options.closureRequestId ?? randomUUID();
		const intent = buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_closure_fixture", "test");
		return {
			schemaVersion: 1,
			taskIdentity: s.sourceTask,
			workspacePath: s.scope.workspacePath,
			sourceWorktreePath: null,
			sourceBoardColumnId: "trash",
			sourceTaskUpdatedAtEpochMs: s.sourceTask.taskIncarnationCreatedAtEpochMs,
			request: { taskId: s.sourceTask.taskId },
			intent,
			progress: {
				closureRequestId,
				phase: options.progressPhase,
				attemptCount: 0,
				lastError: null,
				recoveryCondition: null,
				nextRetryAtEpochMs: null,
			},
			archiveManifest: null,
			closureRecord: null,
			lastAttemptRuntimeInstanceId: null,
			lastRecoveryProbeFingerprint: null,
			...(options.reopeningPhase
				? {
						reopening: {
							reopeningRequestId: closureRequestId,
							request: { taskId: s.sourceTask.taskId },
							intent,
							phase: options.reopeningPhase,
							startedAtEpochMs: 1_500,
							sourceTaskUpdatedAtEpochMs: s.sourceTask.taskIncarnationCreatedAtEpochMs,
							lastError: null,
						},
					}
				: {}),
		};
	};

	it("重开完成后卡片残留终态 taskClosureOperationProgress（cancelled/completed）时，预检、认领与离线胶囊合龙均不误报 task_closure_in_progress", async () => {
		for (const terminalPhase of ["cancelled", "completed"] as const) {
			const closureRequestId = randomUUID();
			const s = await scenario({
				cardOverrides: {
					taskClosureOperationProgress: {
						closureRequestId,
						phase: terminalPhase,
						attemptCount: 0,
						lastError: null,
						recoveryCondition: null,
						nextRetryAtEpochMs: null,
					},
				},
			});
			try {
				await writeTaskClosureOperation(
					buildClosureOperationFixture(s, {
						closureRequestId,
						progressPhase: terminalPhase,
						reopeningPhase: "completed",
					}),
				);
				const preview = await s.service.preview(s.scope, {
					taskIds: [s.sourceTask.taskId],
					prerequisiteHaveCommits: [],
				});
				expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).not.toContain("task_closure_in_progress");

				const trees = await computeGitWorkingStateTrees(s.worktreePath);
				const reconciled = await s.service.reconcileOfflineCapsuleTakeover(s.scope, originOf("grant-reconcile"), {
					claimId: randomUUID(),
					capsuleId: randomUUID(),
					sourceTask: s.sourceTask,
					claimedTaskOnPeerInstance: {
						workspaceId: "ws-b",
						taskId: s.sourceTask.taskId,
						taskIncarnationCreatedAtEpochMs: 2_000,
					},
					expectedSourceBoardColumnId: "in_progress",
					expectedSourceCardUpdatedAtEpochMs: s.sourceTask.taskIncarnationCreatedAtEpochMs,
					expectedSourceGitTrees: trees,
					expectedSourceSideStoreFingerprints: {},
				});
				expect(reconciled.outcome).toBe("released");
			} finally {
				await s.service.close();
			}
		}

		// 验证正常在线认领链路（request -> frozen）同样放行重开完成后的残留终态进度。
		const claimRequestId = randomUUID();
		const sClaim = await scenario({
			cardOverrides: {
				taskClosureOperationProgress: {
					closureRequestId: claimRequestId,
					phase: "cancelled",
					attemptCount: 0,
					lastError: null,
					recoveryCondition: null,
					nextRetryAtEpochMs: null,
				},
			},
		});
		try {
			await writeTaskClosureOperation(
				buildClosureOperationFixture(sClaim, {
					closureRequestId: claimRequestId,
					progressPhase: "cancelled",
					reopeningPhase: "completed",
				}),
			);
			const claimId = randomUUID();
			const requested = await sClaim.service.request(sClaim.scope, originOf("grant-1"), {
				items: [{ claimId, sourceTask: sClaim.sourceTask, busyStrategy: "interrupt" }],
				prerequisiteHaveCommits: [],
			});
			expect(requested.results[0]?.outcome).toBe("accepted");
			const frozen = await sClaim.waitForPhase("grant-1", claimId, "frozen");
			expect(frozen.found).toBe(true);
		} finally {
			await sClaim.service.close();
		}
	});

	it("结案真正进行中（preserving/preservation_waiting_for_recovery/archive_verified/closed_cleanup_pending）时，预检、认领与合龙均阻断", async () => {
		for (const activePhase of [
			"preserving",
			"preservation_waiting_for_recovery",
			"archive_verified",
			"closed_cleanup_pending",
		] as const) {
			const s = await scenario({
				cardOverrides: {
					taskClosureOperationProgress: {
						closureRequestId: randomUUID(),
						phase: activePhase,
						attemptCount: 1,
						lastError: null,
						recoveryCondition: null,
						nextRetryAtEpochMs: null,
					},
				},
			});
			try {
				const preview = await s.service.preview(s.scope, {
					taskIds: [s.sourceTask.taskId],
					prerequisiteHaveCommits: [],
				});
				expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");

				const requested = await s.service.request(s.scope, originOf("grant-1"), {
					items: [{ claimId: randomUUID(), sourceTask: s.sourceTask, busyStrategy: "interrupt" }],
					prerequisiteHaveCommits: [],
				});
				expect(requested.results[0]?.outcome).toBe("rejected");
				if (requested.results[0]?.outcome === "rejected") {
					expect(requested.results[0].blockers.map((blocker) => blocker.code)).toContain(
						"task_closure_in_progress",
					);
				}

				const trees = await computeGitWorkingStateTrees(s.worktreePath);
				const reconciled = await s.service.reconcileOfflineCapsuleTakeover(s.scope, originOf("grant-1"), {
					claimId: randomUUID(),
					capsuleId: randomUUID(),
					sourceTask: s.sourceTask,
					claimedTaskOnPeerInstance: {
						workspaceId: "ws-b",
						taskId: s.sourceTask.taskId,
						taskIncarnationCreatedAtEpochMs: 2_000,
					},
					expectedSourceBoardColumnId: "in_progress",
					expectedSourceCardUpdatedAtEpochMs: s.sourceTask.taskIncarnationCreatedAtEpochMs,
					expectedSourceGitTrees: trees,
					expectedSourceSideStoreFingerprints: {},
				});
				expect(reconciled.outcome).toBe("diverged");
				expect(reconciled.divergenceReason).toBe("task_closure_in_progress");
			} finally {
				await s.service.close();
			}
		}

		// 即使卡片未投影（undefined）但持久化操作存在活跃结案阶段，也必须可靠拦截。
		const sDiskOnly = await scenario();
		try {
			await writeTaskClosureOperation(
				buildClosureOperationFixture(sDiskOnly, {
					progressPhase: "preserving",
				}),
			);
			const preview = await sDiskOnly.service.preview(sDiskOnly.scope, {
				taskIds: [sDiskOnly.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");
			const trees = await computeGitWorkingStateTrees(sDiskOnly.worktreePath);
			const reconciled = await sDiskOnly.service.reconcileOfflineCapsuleTakeover(
				sDiskOnly.scope,
				originOf("grant-1"),
				{
					claimId: randomUUID(),
					capsuleId: randomUUID(),
					sourceTask: sDiskOnly.sourceTask,
					claimedTaskOnPeerInstance: {
						workspaceId: "ws-b",
						taskId: sDiskOnly.sourceTask.taskId,
						taskIncarnationCreatedAtEpochMs: 2_000,
					},
					expectedSourceBoardColumnId: "in_progress",
					expectedSourceCardUpdatedAtEpochMs: sDiskOnly.sourceTask.taskIncarnationCreatedAtEpochMs,
					expectedSourceGitTrees: trees,
					expectedSourceSideStoreFingerprints: {},
				},
			);
			expect(reconciled.outcome).toBe("diverged");
			expect(reconciled.divergenceReason).toBe("task_closure_in_progress");
		} finally {
			await sDiskOnly.service.close();
		}
	});

	it("重开真正进行中（restoring_archive/resuming_session/waiting_for_recovery）即便卡片投影已为 cancelled，预检、认领与合龙仍可靠阻断", async () => {
		for (const activeReopeningPhase of ["restoring_archive", "resuming_session", "waiting_for_recovery"] as const) {
			const closureRequestId = randomUUID();
			const s = await scenario({
				cardOverrides: {
					taskClosureOperationProgress: {
						closureRequestId,
						phase: "cancelled",
						attemptCount: 0,
						lastError: null,
						recoveryCondition: null,
						nextRetryAtEpochMs: null,
					},
				},
			});
			try {
				await writeTaskClosureOperation(
					buildClosureOperationFixture(s, {
						closureRequestId,
						progressPhase: "cancelled",
						reopeningPhase: activeReopeningPhase,
					}),
				);
				const preview = await s.service.preview(s.scope, {
					taskIds: [s.sourceTask.taskId],
					prerequisiteHaveCommits: [],
				});
				expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");

				const requested = await s.service.request(s.scope, originOf("grant-1"), {
					items: [{ claimId: randomUUID(), sourceTask: s.sourceTask, busyStrategy: "interrupt" }],
					prerequisiteHaveCommits: [],
				});
				expect(requested.results[0]?.outcome).toBe("rejected");
				if (requested.results[0]?.outcome === "rejected") {
					expect(requested.results[0].blockers.map((blocker) => blocker.code)).toContain(
						"task_closure_in_progress",
					);
				}

				const trees = await computeGitWorkingStateTrees(s.worktreePath);
				const reconciled = await s.service.reconcileOfflineCapsuleTakeover(s.scope, originOf("grant-1"), {
					claimId: randomUUID(),
					capsuleId: randomUUID(),
					sourceTask: s.sourceTask,
					claimedTaskOnPeerInstance: {
						workspaceId: "ws-b",
						taskId: s.sourceTask.taskId,
						taskIncarnationCreatedAtEpochMs: 2_000,
					},
					expectedSourceBoardColumnId: "in_progress",
					expectedSourceCardUpdatedAtEpochMs: s.sourceTask.taskIncarnationCreatedAtEpochMs,
					expectedSourceGitTrees: trees,
					expectedSourceSideStoreFingerprints: {},
				});
				expect(reconciled.outcome).toBe("diverged");
				expect(reconciled.divergenceReason).toBe("task_closure_in_progress");
			} finally {
				await s.service.close();
			}
		}
	});

	it("卡片残留陈旧活跃投影但磁盘同 requestId 已转入 cancelled 终态时不再永久误拦；磁盘缺少对应记录时仍保守拦截", async () => {
		const staleRequestId = randomUUID();
		const sCleared = await scenario({
			cardOverrides: {
				taskClosureOperationProgress: {
					closureRequestId: staleRequestId,
					phase: "preservation_waiting_for_recovery",
					attemptCount: 1,
					lastError: null,
					recoveryCondition: null,
					nextRetryAtEpochMs: null,
				},
			},
		});
		try {
			await writeTaskClosureOperation(
				buildClosureOperationFixture(sCleared, {
					closureRequestId: staleRequestId,
					progressPhase: "cancelled",
				}),
			);
			const preview = await sCleared.service.preview(sCleared.scope, {
				taskIds: [sCleared.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).not.toContain("task_closure_in_progress");

			const trees = await computeGitWorkingStateTrees(sCleared.worktreePath);
			const reconciled = await sCleared.service.reconcileOfflineCapsuleTakeover(
				sCleared.scope,
				originOf("grant-stale"),
				{
					claimId: randomUUID(),
					capsuleId: randomUUID(),
					sourceTask: sCleared.sourceTask,
					claimedTaskOnPeerInstance: {
						workspaceId: "ws-b",
						taskId: sCleared.sourceTask.taskId,
						taskIncarnationCreatedAtEpochMs: 2_000,
					},
					expectedSourceBoardColumnId: "in_progress",
					expectedSourceCardUpdatedAtEpochMs: sCleared.sourceTask.taskIncarnationCreatedAtEpochMs,
					expectedSourceGitTrees: trees,
					expectedSourceSideStoreFingerprints: {},
				},
			);
			expect(reconciled.outcome).toBe("released");
		} finally {
			await sCleared.service.close();
		}

		// 若磁盘只有另一 requestId 的终态记录，找不到卡片活跃投影对应的权威记录，仍应保守拦截。
		const activeRequestId = randomUUID();
		const sUnmatched = await scenario({
			cardOverrides: {
				taskClosureOperationProgress: {
					closureRequestId: activeRequestId,
					phase: "preserving",
					attemptCount: 1,
					lastError: null,
					recoveryCondition: null,
					nextRetryAtEpochMs: null,
				},
			},
		});
		try {
			await writeTaskClosureOperation(
				buildClosureOperationFixture(sUnmatched, {
					closureRequestId: randomUUID(),
					progressPhase: "cancelled",
				}),
			);
			const preview = await sUnmatched.service.preview(sUnmatched.scope, {
				taskIds: [sUnmatched.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");
		} finally {
			await sUnmatched.service.close();
		}
	});

	it("已重开的非 Done 卡在线迁出时必须对 taskClosureSummary 脱敏，不得泄露源机绝对归档路径与本地 Git ref", async () => {
		const closureRequestId = randomUUID();
		const s = await scenario({
			cardOverrides: {
				taskClosureSummary: {
					closureRequestId,
					taskIdentity: {
						workspaceId: "source-ws",
						taskId: "rel01",
						taskIncarnationCreatedAtEpochMs: 1_000,
					},
					details: {
						outcome: "delivery_accepted",
						evidence: [],
						acceptedDeliverables: [],
					},
					recordedAtEpochMs: 1_200,
					actor: { actorKind: "human_user" },
					eventKind: "reopened",
					previousClosureRequestId: null,
					isCurrentlyClosed: false,
					archiveManifest: {
						archiveDirectory: "/Users/source-host/.cline/kanban/task-closure-preserved-artifacts/secret-dir",
						headCommit: "1111111111111111111111111111111111111111",
						persistentHeadReference: "refs/kanban/closed/rel01",
						verifiedAtEpochMs: 1_100,
						availability: "verified_recoverable",
						preservedFileCount: 2,
						selectedArtifactRelativePaths: [],
					},
				},
				taskClosureOperationProgress: {
					closureRequestId,
					phase: "cancelled",
					attemptCount: 0,
					lastError: null,
					recoveryCondition: null,
					nextRetryAtEpochMs: null,
				},
			},
		});
		try {
			const claimId = randomUUID();
			const requested = await s.service.request(s.scope, originOf("grant-1"), {
				items: [{ claimId, sourceTask: s.sourceTask, busyStrategy: "interrupt" }],
				prerequisiteHaveCommits: [],
			});
			expect(requested.results[0]?.outcome).toBe("accepted");
			const frozen = await s.waitForPhase("grant-1", claimId, "frozen");
			const cardBlob = frozen.found
				? frozen.manifest?.blobs.find((blob) => blob.kind === "task_card_snapshot")
				: undefined;
			expect(cardBlob).toBeDefined();
			if (!cardBlob) throw new Error("缺少 task_card_snapshot 材料对象");
			const readBack = await s.service.readMaterialBlob(s.scope, originOf("grant-1"), {
				claimId,
				blobSha256: cardBlob.sha256,
				offset: 0,
				length: 1_000_000,
			});
			const parsed = JSON.parse(Buffer.from(readBack.dataBase64, "base64").toString("utf8")) as {
				card: RuntimeBoardCard;
			};
			expect(parsed.card.taskClosureSummary?.archiveManifest.archiveDirectory).toBe("");
			expect(parsed.card.taskClosureSummary?.archiveManifest.persistentHeadReference).toBeNull();
			expect(parsed.card.taskClosureSummary?.archiveManifest.availability).toBe("historical_artifacts_unavailable");
		} finally {
			await s.service.close();
		}
	});

	it("单卡持久化结案操作 JSON 损坏时只保守拦截该卡，不拖垮整批预检、认领与合龙", async () => {
		const s = await scenario();
		const brokenTaskId = "rel02";
		const brokenCreatedAt = 1_000;
		const brokenCard: RuntimeBoardCard = {
			id: brokenTaskId,
			title: "损坏结案记录的任务",
			prompt: "正文",
			startInPlanMode: false,
			baseRef: "main",
			createdAt: brokenCreatedAt,
			updatedAt: brokenCreatedAt,
		};
		await mutateWorkspaceState(
			s.scope.workspacePath,
			buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_broken", "test"),
			(state) => ({
				board: {
					...state.board,
					columns: state.board.columns.map((column) =>
						column.id === "in_progress" ? { ...column, cards: [...column.cards, brokenCard] } : column,
					),
				},
				value: undefined,
			}),
		);
		const brokenWorktree = await ensureTaskWorktreeIfDoesntExist({
			cwd: s.scope.workspacePath,
			taskId: brokenTaskId,
			baseRef: "main",
		});
		if (!brokenWorktree.ok) throw new Error(brokenWorktree.error);
		const brokenIdentity = {
			workspaceId: s.scope.workspaceId,
			taskId: brokenTaskId,
			taskIncarnationCreatedAtEpochMs: brokenCreatedAt,
		};
		const brokenDir = taskClosureOperationDirectory(brokenIdentity, randomUUID());
		await mkdir(brokenDir, { recursive: true });
		await writeFile(join(brokenDir, "operation.json"), "{corrupted-json", "utf8");

		try {
			const preview = await s.service.preview(s.scope, {
				taskIds: [s.sourceTask.taskId, brokenTaskId],
				prerequisiteHaveCommits: [],
			});
			expect(preview.tasks).toHaveLength(2);
			expect(preview.tasks[0]?.blockers.map((blocker) => blocker.code)).not.toContain("task_closure_in_progress");
			expect(preview.tasks[1]?.blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");

			const healthyClaimId = randomUUID();
			const brokenClaimId = randomUUID();
			const requested = await s.service.request(s.scope, originOf("grant-batch"), {
				items: [
					{ claimId: healthyClaimId, sourceTask: s.sourceTask, busyStrategy: "interrupt" },
					{ claimId: brokenClaimId, sourceTask: brokenIdentity, busyStrategy: "interrupt" },
				],
				prerequisiteHaveCommits: [],
			});
			expect(requested.results).toHaveLength(2);
			expect(requested.results[0]?.outcome).toBe("accepted");
			expect(requested.results[1]?.outcome).toBe("rejected");
			if (requested.results[1]?.outcome === "rejected") {
				expect(requested.results[1].blockers.map((blocker) => blocker.code)).toContain("task_closure_in_progress");
			}
			await s.waitForPhase("grant-batch", healthyClaimId, "frozen");

			const brokenTrees = await computeGitWorkingStateTrees(brokenWorktree.path);
			const reconciled = await s.service.reconcileOfflineCapsuleTakeover(s.scope, originOf("grant-batch"), {
				claimId: randomUUID(),
				capsuleId: randomUUID(),
				sourceTask: brokenIdentity,
				claimedTaskOnPeerInstance: {
					workspaceId: "ws-b",
					taskId: brokenTaskId,
					taskIncarnationCreatedAtEpochMs: 2_000,
				},
				expectedSourceBoardColumnId: "in_progress",
				expectedSourceCardUpdatedAtEpochMs: brokenCreatedAt,
				expectedSourceGitTrees: brokenTrees,
				expectedSourceSideStoreFingerprints: {},
			});
			expect(reconciled.outcome).toBe("diverged");
			expect(reconciled.divergenceReason).toBe("task_closure_in_progress");
		} finally {
			await s.service.close();
		}
	});

	it("冻结完成后若磁盘出现活跃重开操作，commit 必须中止迁出而非返回 released", async () => {
		const s = await scenario();
		try {
			const claimId = randomUUID();
			const requested = await s.service.request(s.scope, originOf("grant-commit-guard"), {
				items: [{ claimId, sourceTask: s.sourceTask, busyStrategy: "interrupt" }],
				prerequisiteHaveCommits: [],
			});
			expect(requested.results[0]?.outcome).toBe("accepted");
			const frozen = await s.waitForPhase("grant-commit-guard", claimId, "frozen");

			await writeTaskClosureOperation(
				buildClosureOperationFixture(s, {
					progressPhase: "cancelled",
					reopeningPhase: "restoring_archive",
				}),
			);

			const committed = await s.service.commit(s.scope, originOf("grant-commit-guard"), {
				claimId,
				readbackEvidence: s.evidenceOf(frozen),
				claimedTaskOnPeerInstance: {
					workspaceId: "ws-b",
					taskId: s.sourceTask.taskId,
					taskIncarnationCreatedAtEpochMs: 99,
				},
			});
			expect(committed.outcome).toBe("aborted");
			expect(committed.status?.found && committed.status.phase).toBe("aborted");
			expect((await s.readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		} finally {
			await s.service.close();
		}
	});

	it.each(["card", "session"])("本机 Codex 对话凭 %s 阻止在线认领和离线合龙，不设来源围栏", async (evidence) => {
		const { scope, service, sourceTask, readCard } = await scenario({
			withoutWorktree: true,
			cardOverrides: {
				agentId: "codex",
				initialSessionTransport: evidence === "card" ? "codex_app_server_subprocess" : undefined,
			},
		});
		try {
			const { taskId } = sourceTask;
			if (evidence === "session") {
				await mutateWorkspaceState(
					scope.workspacePath,
					buildTaskMutationIntentForKanbanRuntimeSystemComponent("test_seed_local_chat", "test"),
					(state) => ({
						board: state.board,
						sessions: {
							[taskId]: {
								...createDefaultAcpSummary(taskId, "codex"),
								sessionTransport: "codex_app_server_subprocess",
								startedAt: 1,
							},
						},
						value: undefined,
					}),
				);
			}
			const preview = await service.preview(scope, { taskIds: [taskId], prerequisiteHaveCommits: [] });
			expect(preview.tasks[0]?.blockers[0]?.detailCode).toBe("local_native_chat_binding");
			const origin = originOf("grant-1");
			const request = await service.request(scope, origin, {
				items: [{ claimId: randomUUID(), sourceTask, busyStrategy: "interrupt", transferMode: "card_only" }],
				prerequisiteHaveCommits: [],
			});
			expect(request.results[0]).toMatchObject({ outcome: "rejected", rejectionCode: "blocked" });
			const reconciliation = await service.reconcileOfflineCapsuleTakeover(scope, origin, {
				claimId: randomUUID(),
				capsuleId: randomUUID(),
				sourceTask,
				claimedTaskOnPeerInstance: { ...sourceTask, workspaceId: "ws-b" },
				expectedSourceBoardColumnId: "in_progress",
				expectedSourceCardUpdatedAtEpochMs: sourceTask.taskIncarnationCreatedAtEpochMs,
				expectedSourceGitTrees: null,
			});
			expect(reconciliation).toMatchObject({ outcome: "diverged", divergenceReason: "local_native_chat_binding" });
			expect((await readCard())?.taskPeerInstanceOwnershipTransfer).toBeUndefined();
		} finally {
			await service.close();
		}
	});
});
