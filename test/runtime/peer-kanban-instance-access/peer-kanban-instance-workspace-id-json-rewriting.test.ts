import { describe, expect, it } from "vitest";
import {
	PeerKanbanInstanceWorkspaceIdRewriteRejectedError,
	qualifyBareWorkspaceIdsFromOwningKanbanInstance,
	rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance,
} from "../../../src/core/peer-kanban-instance-workspace-id-json-rewriting";

const OWNER = "bbbbbbbbbbbb";
const OTHER = "cccccccccccc";

describe("发往所属实例的请求：限定 ID → 裸 ID", () => {
	it("改写 batch 输入里各层的项目 ID，其余字段原样保留", () => {
		const batchInput = {
			"0": { taskId: "6fb5e", workspaceId: `${OWNER}~cline-kanban` },
			"1": {
				kanbanBoardCard: {
					workUnitType: "kanban_board_card",
					workspaceId: `${OWNER}~cline-kanban`,
					taskId: "6fb5e",
				},
				projectIds: [`${OWNER}~cline-kanban`, `${OWNER}~my-ai-setup`],
				note: "正文里出现 bbbbbbbbbbbb~cline-kanban 不被改写",
			},
		};
		expect(rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(batchInput, OWNER)).toEqual({
			"0": { taskId: "6fb5e", workspaceId: "cline-kanban" },
			"1": {
				kanbanBoardCard: { workUnitType: "kanban_board_card", workspaceId: "cline-kanban", taskId: "6fb5e" },
				projectIds: ["cline-kanban", "my-ai-setup"],
				note: "正文里出现 bbbbbbbbbbbb~cline-kanban 不被改写",
			},
		});
	});

	it.each([
		["本机项目 ID", { targetWorkspaceId: "cline-kanban" }],
		["另一个实例的项目 ID", { workspaceId: `${OTHER}~cline-kanban` }],
		["形状不合法的限定 ID", { workspaceId: "short~cline-kanban" }],
		["数组里混入的本机 ID", { projectIds: [`${OWNER}~a`, "b"] }],
		["映射键里的本机 ID", { mostRecentlyUsedTaskCreateBaseRefByProjectId: { "cline-kanban": "main" } }],
	])("请求里出现%s时拒绝发送，而不是让所属实例把它当成自己的同名项目", (_description, input) => {
		expect(() => rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(input, OWNER)).toThrow(
			PeerKanbanInstanceWorkspaceIdRewriteRejectedError,
		);
	});

	it("与看板项目无关、只是名字相近的字段不受影响", () => {
		const input = { alibabaWorkspaceId: "llm-abc", id: "cline-kanban", workspacePath: "/repo" };
		expect(rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(input, OWNER)).toEqual(input);
	});
});

describe("所属实例的响应：裸 ID → 限定 ID", () => {
	it("收件清单只限定接收项目，保留发送实例的原始项目 ID", () => {
		const sourceAttribution = { instanceId: OTHER, workspaceId: "sender" };
		const response = { entry: { workspaceId: "inbox", sourceAttribution } };
		expect(qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER)).toEqual({
			entry: { workspaceId: `${OWNER}~inbox`, sourceAttribution },
		});
	});

	it("给各层项目 ID 加上所属实例的限定，包括数组和以项目 ID 为键的映射", () => {
		const response = [
			{
				result: {
					data: {
						kanbanBoardCard: { workspaceId: "cline-kanban", taskId: "6fb5e" },
						currentProjectId: "cline-kanban",
						sameRepositoryWorkspaceIds: ["cline-kanban", "cline-kanban-2"],
						mostRecentlyUsedTaskCreateBaseRefByProjectId: { "cline-kanban": "main" },
						nullable: { workspaceId: null },
					},
				},
			},
		];
		expect(qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER)).toEqual([
			{
				result: {
					data: {
						kanbanBoardCard: { workspaceId: `${OWNER}~cline-kanban`, taskId: "6fb5e" },
						currentProjectId: `${OWNER}~cline-kanban`,
						sameRepositoryWorkspaceIds: [`${OWNER}~cline-kanban`, `${OWNER}~cline-kanban-2`],
						mostRecentlyUsedTaskCreateBaseRefByProjectId: { [`${OWNER}~cline-kanban`]: "main" },
						nullable: { workspaceId: null },
					},
				},
			},
		]);
	});

	it("请求改写与响应改写互为逆运算", () => {
		const bare = { workspaceId: "cline-kanban", nested: [{ projectId: "my-ai-setup" }] };
		expect(
			rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
				qualifyBareWorkspaceIdsFromOwningKanbanInstance(bare, OWNER),
				OWNER,
			),
		).toEqual(bare);
	});

	it("不进入不透明子树：工具调用原文与转述的发起方保持原样", () => {
		const response = {
			messages: [
				{
					workspaceId: "cline-kanban",
					meta: {
						structuredToolCall: {
							rawInput: { projectId: "my-gcp-project", workspaceId: "slack-workspace" },
							rawOutput: [{ projectId: "another" }],
							protocolMetadata: { workspaceId: "x" },
						},
					},
				},
			],
			history: [
				{
					actor: {
						kanbanActorKind: "kanban_peer_instance_forwarded_actor",
						originPersistentKanbanInstanceId: "aaaaaaaaaaaa",
						actorAsResolvedByOriginKanbanInstance: {
							kanbanActorKind: "kanban_board_card_work_unit",
							actingKanbanBoardCardWorkUnit: { workspaceId: "cline-kanban", taskId: "cc1b8" },
						},
					},
				},
				{
					// 所属实例自己的卡作为行动者：它的项目确实在所属实例上，照常加限定。
					actor: {
						kanbanActorKind: "kanban_board_card_work_unit",
						actingKanbanBoardCardWorkUnit: { workspaceId: "cline-kanban", taskId: "0030c" },
					},
				},
			],
			report: { evidence: { projectId: "kept" } },
		};
		const rewritten = qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER);
		expect(rewritten.messages[0]?.workspaceId).toBe(`${OWNER}~cline-kanban`);
		expect(rewritten.messages[0]?.meta.structuredToolCall).toEqual(response.messages[0]?.meta.structuredToolCall);
		expect(rewritten.history[0]?.actor.actorAsResolvedByOriginKanbanInstance).toEqual(
			response.history[0]?.actor.actorAsResolvedByOriginKanbanInstance,
		);
		expect(rewritten.history[1]?.actor.actingKanbanBoardCardWorkUnit?.workspaceId).toBe(`${OWNER}~cline-kanban`);
		expect(rewritten.report.evidence).toEqual({ projectId: "kept" });
		// 请求方向同样不进入：自由内容里出现这些键名不会让请求被拒。
		expect(
			rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
				{ workspaceId: `${OWNER}~cline-kanban`, evidence: { projectId: "kept" }, targetWorkspaceId: "" },
				OWNER,
			),
		).toEqual({ workspaceId: "cline-kanban", evidence: { projectId: "kept" }, targetWorkspaceId: "" });
	});

	it("跨实例认领字段里属于对端实例的卡引用不加限定，发起者照常改写", () => {
		const response = {
			card: {
				workspaceId: "cline-kanban",
				taskPeerInstanceOwnershipTransfer: {
					role: "releasing_to_peer_instance",
					claimedTaskOnPeerInstance: {
						workspaceId: "repo-on-claimant",
						taskId: "t1",
						taskIncarnationCreatedAtEpochMs: 1,
					},
				},
			},
			claimed: {
				taskPeerInstanceOwnershipTransfer: {
					role: "claimed_from_peer_instance",
					sourceTask: { workspaceId: "repo-on-source", taskId: "t2", taskIncarnationCreatedAtEpochMs: 2 },
					claimInitiator: {
						initiatorKind: "kanban_work_unit",
						workUnit: { kind: "task", workspaceId: "cline-kanban", taskId: "t3" },
					},
				},
			},
		};
		const rewritten = qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER);
		expect(rewritten.card.workspaceId).toBe(`${OWNER}~cline-kanban`);
		expect(rewritten.card.taskPeerInstanceOwnershipTransfer.claimedTaskOnPeerInstance.workspaceId).toBe(
			"repo-on-claimant",
		);
		expect(rewritten.claimed.taskPeerInstanceOwnershipTransfer.sourceTask.workspaceId).toBe("repo-on-source");
		expect(rewritten.claimed.taskPeerInstanceOwnershipTransfer.claimInitiator.workUnit.workspaceId).toBe(
			`${OWNER}~cline-kanban`,
		);
	});

	it("空字符串和已带限定的值原样保留，不二次包装", () => {
		const response = { workspaceId: "", projectId: `${OTHER}~x` };
		expect(qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER)).toEqual(response);
	});
});
