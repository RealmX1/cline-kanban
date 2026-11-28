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

	it("空字符串和已带限定的值原样保留，不二次包装", () => {
		const response = { workspaceId: "", projectId: `${OTHER}~x` };
		expect(qualifyBareWorkspaceIdsFromOwningKanbanInstance(response, OWNER)).toEqual(response);
	});
});
