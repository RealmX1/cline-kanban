import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	isKanbanActorTreatedAsUnresolvedForConfirmationGateAndObligationRules,
	type KanbanActor,
} from "../../../src/core/inter-work-unit-relation-ledger-event-contract";
import {
	decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
	encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
} from "../../../src/core/peer-kanban-instance-forwarded-request-origin-actor";
import {
	type KanbanRequestOriginActorEvidence,
	type PeerKanbanInstanceRequestOrigin,
	resolveKanbanActorFromRequestOriginEvidence,
} from "../../../src/inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { inferMessageBodyAuthorshipIntentExtractionTreatmentFromActor } from "../../../src/inter-work-unit-relation-ledger/task-message-delivery-request-event-recording";
import {
	createBacklogTaskCardForPeerKanbanInstance,
	readPeerKanbanInstanceOriginatedBacklogTaskCreationStatus,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-originated-backlog-task-creation";
import { buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-originated-task-message-delivery";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { loadWorkspaceBoardById, loadWorkspaceContext, loadWorkspaceState } from "../../../src/state/workspace-state";
import { applyKanbanCliTaskBoardMutation } from "../../../src/trpc/kanban-cli-task-board-mutation-api";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const cardActorOnOrigin = {
	kanbanActorKind: "kanban_board_card_work_unit",
	actingKanbanBoardCardWorkUnit: {
		workUnitType: "kanban_board_card",
		workspaceId: "cline-kanban",
		taskId: "cc1b8",
		taskIncarnationCreatedAtEpochMs: 1,
	},
};

function origin(actor: Record<string, unknown> | null): PeerKanbanInstanceRequestOrigin {
	return {
		originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
		originKanbanInstanceDisplayName: "M2",
		peerKanbanInstanceAccessGrantId: "grant-1",
		actorAsResolvedByOriginKanbanInstance: actor,
	};
}

function evidenceFrom(peerOrigin: PeerKanbanInstanceRequestOrigin): KanbanRequestOriginActorEvidence {
	return {
		decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
		webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
		peerKanbanInstanceRequestOrigin: peerOrigin,
	};
}

const lookupsThatMustNotBeConsulted = {
	findKanbanBoardCardIncarnationForActorResolution: async () => {
		throw new Error("来访请求不得在本机查卡");
	},
	findWorkspaceIdByRepositoryPathForActorResolution: async () => {
		throw new Error("来访请求不得在本机查项目");
	},
};

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("转述发起方的请求头", () => {
	it("往返；残缺、超长或不是行动者形状的值一律当作未转述", () => {
		const encoded = encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(cardActorOnOrigin);
		expect(decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(encoded ?? undefined)).toEqual(
			cardActorOnOrigin,
		);
		expect(decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(undefined)).toBeNull();
		expect(decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue("not-base64-json")).toBeNull();
		expect(
			decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
				Buffer.from(JSON.stringify({ noActorKind: true })).toString("base64url"),
			),
		).toBeNull();
		expect(
			decodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
				Buffer.from(JSON.stringify(["array"])).toString("base64url"),
			),
		).toBeNull();
		expect(
			encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue({
				kanbanActorKind: "x",
				padding: "p".repeat(40_000),
			}),
		).toBeNull();
	});
});

describe("来访请求的行动者解析", () => {
	it("记成来自其他实例的转发行动者，不在本机查卡，也不映射成本机同号的卡", async () => {
		const resolved = await resolveKanbanActorFromRequestOriginEvidence(
			evidenceFrom(origin(cardActorOnOrigin)),
			lookupsThatMustNotBeConsulted,
		);
		expect(resolved.resolvedKanbanActor).toEqual({
			kanbanActorKind: "kanban_peer_instance_forwarded_actor",
			...origin(cardActorOnOrigin),
		});
		expect(resolved.actorRepositoryIdentityAtEventTime).toBeNull();
		expect(resolved.actorKanbanTaskConversationSessionId).toBeNull();
	});

	it("在确认、门、义务规则里按未解析处理：另一个实例的自述不能充当本机的确认", async () => {
		const { resolvedKanbanActor } = await resolveKanbanActorFromRequestOriginEvidence(
			evidenceFrom(origin(cardActorOnOrigin)),
			lookupsThatMustNotBeConsulted,
		);
		expect(isKanbanActorTreatedAsUnresolvedForConfirmationGateAndObligationRules(resolvedKanbanActor)).toBe(true);
	});

	it("消息作者归因沿用同机语义：agent 发的正文在另一台机器上同样只是协作上下文", () => {
		const forwarded = (actor: Record<string, unknown> | null): KanbanActor => ({
			kanbanActorKind: "kanban_peer_instance_forwarded_actor",
			...origin(actor),
		});
		expect(inferMessageBodyAuthorshipIntentExtractionTreatmentFromActor(forwarded(cardActorOnOrigin))).toBe(
			"context_only_never_quote_as_user_statement",
		);
		for (const notAnAgent of [
			{ kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" },
			{ kanbanActorKind: "kanban_cli_invocation_without_task_or_session_environment" },
			{ kanbanActorKind: "some_future_kind" },
			null,
		]) {
			expect(inferMessageBodyAuthorshipIntentExtractionTreatmentFromActor(forwarded(notAnAgent))).toBe(
				"message_body_authorship_not_determinable_from_request_origin",
			);
		}
	});
});

describe("跨实例消息的来源行", () => {
	it("按转述的发起方给出设备、任务与作者类型", () => {
		expect(buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(origin(cardActorOnOrigin))).toEqual({
			originLine: "【跨实例消息｜来自 M2 · cline-kanban/cc1b8 的 agent】",
			queueSourceLabel: "M2 · cline-kanban/cc1b8 的 agent",
		});
		expect(
			buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(
				origin({ kanbanActorKind: "kanban_web_ui_user_gesture_with_verified_page_load_nonce" }),
			).originLine,
		).toBe("【跨实例消息｜来自 M2 的看板用户】");
		expect(buildPeerKanbanInstanceOriginatedTaskMessageOriginPresentation(origin(null)).originLine).toBe(
			"【跨实例消息｜来自 M2】",
		);
	});
});

describe("跨实例建卡", () => {
	async function scenario() {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", fixture.isolatedHomeDirectoryPath);
		const repository = fixture.createNonBareRepository({
			repositoryDirectoryName: "shared-fixture-project",
			initialBranchName: "main",
		});
		await writeFile(join(repository.repositoryPath, "initial.txt"), "隔离建卡回归\n");
		repository.commitAllRepositoryFilesAtDate({
			message: "建立隔离仓库",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		await loadWorkspaceState(repository.repositoryPath);
		const context = await loadWorkspaceContext(repository.repositoryPath);
		const scope = { workspaceId: context.workspaceId, workspacePath: repository.repositoryPath };
		let boardMutationCalls = 0;
		// 模拟受理在某一步中断：建卡之前，或卡已落盘、回执还没写回受理记录之前。
		let interruption: "none" | "before_card_is_written" | "after_card_is_written" = "none";
		const deps = {
			applyKanbanCliTaskBoardMutation: async (
				...args: Parameters<typeof applyKanbanCliTaskBoardMutation> extends [unknown, ...infer Rest] ? Rest : never
			) => {
				boardMutationCalls += 1;
				if (interruption === "before_card_is_written") throw new Error("模拟：建卡前中断");
				const response = await applyKanbanCliTaskBoardMutation(
					{
						broadcastRuntimeWorkspaceStateUpdated: () => undefined,
						broadcastRuntimeProjectsUpdated: () => undefined,
					},
					...args,
				);
				if (interruption === "after_card_is_written") throw new Error("模拟：卡已落盘后中断");
				return response;
			},
		};
		const peerOrigin = origin(cardActorOnOrigin);
		const create = (idempotencyKey: string, prompt = "跨实例建卡回归", from = peerOrigin, legacy = false) =>
			createBacklogTaskCardForPeerKanbanInstance(deps, scope, from, evidenceFrom(from), {
				idempotencyKey,
				requested: {
					prompt,
					title: "来访实例建的卡",
					startInPlanMode: true,
					...(legacy ? { autoReviewEnabled: true, autoReviewMode: "pr" as const } : {}),
				},
			});
		const cardsOnBoard = async () =>
			(await loadWorkspaceBoardById(scope.workspaceId)).columns.flatMap((column) => column.cards);
		const status = (idempotencyKey: string, from = peerOrigin) =>
			readPeerKanbanInstanceOriginatedBacklogTaskCreationStatus(scope, from, { idempotencyKey });
		return {
			create,
			status,
			cardsOnBoard,
			boardMutationCalls: () => boardMutationCalls,
			interruptNextCreation: (at: typeof interruption) => {
				interruption = at;
			},
		};
	}

	it("「接收新任务」关着时拒绝建卡，不触碰看板", async () => {
		const { create, cardsOnBoard, boardMutationCalls } = await scenario();
		expect(await create("creation-key-1")).toMatchObject({ ok: false, owningInstanceDoesNotAcceptNewTasks: true });
		expect(boardMutationCalls()).toBe(0);
		expect(await cardsOnBoard()).toHaveLength(0);
	});

	it("旧实例建卡重试保留原始幂等判别，配置不传入活动卡", async () => {
		const { create, cardsOnBoard } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		const first = await create("legacy-key", "旧卡", undefined, true);
		expect(first.ok).toBe(true);
		expect(await create("legacy-key", "旧卡", undefined, true)).toMatchObject({
			createdByEarlierRequestWithSameIdempotencyKey: true,
			taskId: first.taskId,
		});
		expect(await create("legacy-key", "旧卡")).toMatchObject({ idempotencyConflict: true });
		const cards = await cardsOnBoard();
		expect(cards).toHaveLength(1);
		expect(cards[0]).not.toHaveProperty("autoReviewEnabled");
		expect(cards[0]).not.toHaveProperty("autoReviewMode");
	});
	it("同键重试返回同一张卡；同键不同内容是冲突；并发同键只建一张", async () => {
		const { create, cardsOnBoard } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		const first = await create("creation-key-1");
		expect(first).toMatchObject({ ok: true, createdByEarlierRequestWithSameIdempotencyKey: false });
		const retried = await create("creation-key-1");
		expect(retried).toMatchObject({
			ok: true,
			createdByEarlierRequestWithSameIdempotencyKey: true,
			taskId: first.taskId,
			taskIncarnationCreatedAtEpochMs: first.taskIncarnationCreatedAtEpochMs,
		});
		expect(await create("creation-key-1", "换了内容")).toMatchObject({ ok: false, idempotencyConflict: true });
		const concurrent = await Promise.all([create("creation-key-2"), create("creation-key-2")]);
		expect(new Set(concurrent.map((response) => response.taskId)).size).toBe(1);
		expect(concurrent.filter((response) => response.createdByEarlierRequestWithSameIdempotencyKey)).toHaveLength(1);
		expect((await cardsOnBoard()).map((card) => card.title)).toEqual(["来访实例建的卡", "来访实例建的卡"]);
	});

	it("卡已落盘、受理记录还没写回时中断：重试认领的是那一次建出的卡，不再建第二张", async () => {
		const { create, status, cardsOnBoard, interruptNextCreation } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		interruptNextCreation("after_card_is_written");
		await expect(create("creation-key-1")).rejects.toThrow("卡已落盘后中断");
		const [cardFromInterruptedAttempt] = await cardsOnBoard();
		expect(cardFromInterruptedAttempt).toBeDefined();
		// 回执没写回，但卡确实在：按键查得到。
		expect(await status("creation-key-1")).toMatchObject({ found: true, taskId: cardFromInterruptedAttempt?.id });

		interruptNextCreation("none");
		expect(await create("creation-key-1")).toMatchObject({
			ok: true,
			createdByEarlierRequestWithSameIdempotencyKey: true,
			taskId: cardFromInterruptedAttempt?.id,
			taskIncarnationCreatedAtEpochMs: cardFromInterruptedAttempt?.createdAt,
		});
		expect(await cardsOnBoard()).toHaveLength(1);
	});

	it("建卡前中断：重试才真正建卡；内容相同的另一张卡不会被错认成这次请求的结果", async () => {
		const { create, status, cardsOnBoard, interruptNextCreation } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		interruptNextCreation("before_card_is_written");
		await expect(create("creation-key-1")).rejects.toThrow("建卡前中断");
		expect(await cardsOnBoard()).toHaveLength(0);
		expect(await status("creation-key-1")).toEqual({ found: false });

		interruptNextCreation("none");
		// 另一次请求（不同的键）建了一张内容完全相同的卡。
		const unrelated = await create("creation-key-2");
		expect(unrelated).toMatchObject({ ok: true, createdByEarlierRequestWithSameIdempotencyKey: false });

		const retried = await create("creation-key-1");
		expect(retried).toMatchObject({ ok: true, createdByEarlierRequestWithSameIdempotencyKey: false });
		expect(retried.taskId).not.toBe(unrelated.taskId);
		expect(await cardsOnBoard()).toHaveLength(2);
	});

	it("已建过卡的请求在「接收新任务」关闭后重放，仍然拿到原来那张卡；新请求被拒", async () => {
		const { create, status, cardsOnBoard } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		const first = await create("creation-key-1");
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: false });
		expect(await create("creation-key-1")).toMatchObject({
			ok: true,
			createdByEarlierRequestWithSameIdempotencyKey: true,
			taskId: first.taskId,
		});
		expect(await create("creation-key-2")).toMatchObject({ ok: false, owningInstanceDoesNotAcceptNewTasks: true });
		expect(await cardsOnBoard()).toHaveLength(1);
		// 按键查询只认本 grant 名下的记录。
		expect(await status("creation-key-1")).toMatchObject({ found: true, taskId: first.taskId });
		expect(await status("creation-key-2")).toEqual({ found: false });
		expect(
			await status("creation-key-1", { ...origin(cardActorOnOrigin), peerKanbanInstanceAccessGrantId: "grant-2" }),
		).toEqual({ found: false });
	});

	it("不同 grant 的来访方恰好用了同一个键互不影响；自报同一个实例 ID 也抢不到别人的键", async () => {
		const { create, cardsOnBoard } = await scenario();
		await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true });
		const fromM2 = await create("creation-key-1");
		// 幂等键的命名空间是所属实例签发的 grantId，不是来访方握手时自报的实例 ID：
		// 这里故意让第二个来访方自报与第一个相同的实例 ID。
		const fromMacMini = await create("creation-key-1", "跨实例建卡回归", {
			...origin(cardActorOnOrigin),
			peerKanbanInstanceAccessGrantId: "grant-2",
			originKanbanInstanceDisplayName: "Mac mini",
		});
		expect(fromMacMini).toMatchObject({ ok: true, createdByEarlierRequestWithSameIdempotencyKey: false });
		expect(fromMacMini.taskId).not.toBe(fromM2.taskId);
		expect(await cardsOnBoard()).toHaveLength(2);
	});
});
