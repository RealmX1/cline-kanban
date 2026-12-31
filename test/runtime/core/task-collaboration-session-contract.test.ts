import { describe, expect, it } from "vitest";
import {
	type RuntimeTaskSessionSummary,
	runtimeTaskConversationSessionMetadataSchema,
} from "../../../src/core/api-contract";
import {
	isTaskConversationSessionWithoutTaskLifecycleAuthority,
	resolveByTheWayMainSessionForkSelection,
	resolveTaskConversationSessionMainContextForkSelection,
} from "../../../src/core/session-activity";

describe("协作会话的角色与启动配置", () => {
	it("接受独立启动配置，并把可写协作会话与主会话的生命周期权限分开", () => {
		const metadata = runtimeTaskConversationSessionMetadataSchema.parse({
			workspaceTaskId: "owner-task",
			taskConversationSessionRole: "task_collaborator",
			taskConversationSessionContextSource: "started_from_scratch",
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: 2,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: "实现另一部分",
			taskConversationSessionLaunchSettings: {
				taskAgentPermissionMode: "bypass_all_permission_prompts",
				startInPlanMode: false,
				sessionTransport: "acp_stdio_subprocess",
			},
		});
		expect(metadata.taskConversationSessionLaunchSettings?.sessionTransport).toBe("acp_stdio_subprocess");
		expect(
			isTaskConversationSessionWithoutTaskLifecycleAuthority({ taskConversationSessionMetadata: metadata }),
		).toBe(true);
		expect(isTaskConversationSessionWithoutTaskLifecycleAuthority({})).toBe(false);
		expect(
			isTaskConversationSessionWithoutTaskLifecycleAuthority({
				taskConversationSessionMetadata: { ...metadata, taskConversationSessionRole: "main" },
			}),
		).toBe(false);
	});
});

// summary 的其他字段不参与 fork 寻址；用最小结构凸显身份与 agent 的约束。
describe("By the way 主对话身份边界", () => {
	it("原生对话不能复刻成无法续接的侧会话", () => {
		const selection = resolveByTheWayMainSessionForkSelection({
			workspaceTaskId: "task-1",
			launchAgentId: "codex",
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				agentId: "codex",
				sessionTransport: "codex_app_server_subprocess",
				agentNativeConversationSessionIdentity: { sourceAgentId: "codex", nativeSessionId: "native-id" },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [],
		});
		expect(selection.forkRejectionReason).toContain("全新上下文");
	});

	it("已有侧问时仍允许按精确原生身份再次复刻", () => {
		const selection = resolveByTheWayMainSessionForkSelection({
			workspaceTaskId: "task-1",
			launchAgentId: "codex",
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				agentId: "codex",
				agentNativeConversationSessionIdentity: { sourceAgentId: "codex", nativeSessionId: "source-native-id" },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [
				{
					taskId: "existing-side-session",
					taskConversationSessionMetadata: {
						workspaceTaskId: "task-1",
						taskConversationSessionRole: "by_the_way",
					},
				} as RuntimeTaskSessionSummary,
			],
		});
		expect(selection).toEqual({
			forkRejectionReason: null,
			mainSessionNativeConversationSessionId: "source-native-id",
		});
	});
	it.each(["claude", "codex"] as const)("拒绝把另一 harness 的主对话交给 %s fork", (launchAgentId) => {
		const otherAgentId = launchAgentId === "claude" ? "codex" : "claude";
		const selection = resolveByTheWayMainSessionForkSelection({
			workspaceTaskId: "task-1",
			launchAgentId,
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				agentId: otherAgentId,
				agentNativeConversationSessionIdentity: { sourceAgentId: otherAgentId, nativeSessionId: "main-native-id" },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [],
		});
		expect(selection.forkRejectionReason).toContain("agent 与当前 By the way agent 不同");
		expect(selection.mainSessionNativeConversationSessionId).toBeUndefined();
	});

	it("不采用 sourceAgentId 不匹配的主身份，也不猜测协作对话", () => {
		const selection = resolveByTheWayMainSessionForkSelection({
			workspaceTaskId: "task-1",
			launchAgentId: "codex",
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				agentId: "codex",
				agentNativeConversationSessionIdentity: { sourceAgentId: "claude", nativeSessionId: "claude-main-id" },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [
				{ taskId: "collaborator", agentId: "codex", workspacePath: "/repo" } as RuntimeTaskSessionSummary,
			],
		});
		expect(selection.forkRejectionReason).toContain("主会话尚未记录可用的");
		expect(selection.mainSessionNativeConversationSessionId).toBeUndefined();
	});
});

const ANTIGRAVITY_MAIN_UUID = "4a5195bb-824b-49ab-bd9b-bb67d0429d72";

describe("协作会话按精确主身份 fork", () => {
	it.each(["claude", "codex", "omp", "antigravity"] as const)("%s 不受已有侧会话次数限制", (agentId) => {
		const nativeSessionId = agentId === "antigravity" ? ANTIGRAVITY_MAIN_UUID : "main-native-id";
		const selection = resolveTaskConversationSessionMainContextForkSelection({
			workspaceTaskId: "task-1",
			sessionRole: "task_collaborator",
			launchAgentId: agentId,
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				taskId: "current-main",
				agentId,
				startedAt: 1,
				agentNativeConversationSessionIdentity: { sourceAgentId: agentId, nativeSessionId },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [
				{
					taskId: "side",
					agentId,
					taskConversationSessionMetadata: {
						workspaceTaskId: "task-1",
						taskConversationSessionRole: "by_the_way",
					},
				} as RuntimeTaskSessionSummary,
			],
		});
		expect(selection).toEqual({
			forkRejectionReason: null,
			mainSessionNativeConversationSessionId: nativeSessionId,
		});
	});
	it("冷重启或跨实例认领后 startedAt 为 null 但保留有效原生身份的主会话仍允许复刻", () => {
		for (const [agentId, nativeSessionId] of [
			["codex", "codex-cold-main-id"],
			["antigravity", ANTIGRAVITY_MAIN_UUID],
		] as const) {
			const selection = resolveTaskConversationSessionMainContextForkSelection({
				workspaceTaskId: "task-1",
				sessionRole: "task_collaborator",
				launchAgentId: agentId,
				mainSessionWorkingDirectoryPath: "/repo",
				mainSessionSummary: {
					taskId: "current-main",
					agentId,
					startedAt: null,
					pid: null,
					agentNativeConversationSessionIdentity: { sourceAgentId: agentId, nativeSessionId },
				} as RuntimeTaskSessionSummary,
				existingTaskConversationSessionSummaries: [],
			});
			expect(selection).toEqual({
				forkRejectionReason: null,
				mainSessionNativeConversationSessionId: nativeSessionId,
			});
		}
	});
	it("真正从未建立对话的主会话（无 startedAt、pid 与原生身份）仍拒绝复刻", () => {
		const selection = resolveTaskConversationSessionMainContextForkSelection({
			workspaceTaskId: "task-1",
			sessionRole: "task_collaborator",
			launchAgentId: "antigravity",
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				taskId: "current-main",
				agentId: "antigravity",
				startedAt: null,
				pid: null,
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [],
		});
		expect(selection.forkRejectionReason).toBe("主会话尚未建立，请使用全新上下文。");
		expect(selection.mainSessionNativeConversationSessionId).toBeUndefined();
	});
	it("Antigravity 主会话记录非 UUID 原生 ID 时拒绝复刻", () => {
		const selection = resolveTaskConversationSessionMainContextForkSelection({
			workspaceTaskId: "task-1",
			sessionRole: "task_collaborator",
			launchAgentId: "antigravity",
			mainSessionWorkingDirectoryPath: "/repo",
			mainSessionSummary: {
				taskId: "current-main",
				agentId: "antigravity",
				startedAt: 1,
				agentNativeConversationSessionIdentity: { sourceAgentId: "antigravity", nativeSessionId: "not-a-uuid" },
			} as RuntimeTaskSessionSummary,
			existingTaskConversationSessionSummaries: [],
		});
		expect(selection.forkRejectionReason).toContain("原生会话 ID 无效");
		expect(selection.mainSessionNativeConversationSessionId).toBeUndefined();
	});
	it.each(["claude", "codex", "omp", "antigravity", "kimi"] as const)(
		"%s 缺少可靠主身份不能回退 cwd-latest",
		(agentId) => {
			const selection = resolveTaskConversationSessionMainContextForkSelection({
				workspaceTaskId: "task-1",
				sessionRole: "task_collaborator",
				launchAgentId: agentId,
				mainSessionWorkingDirectoryPath: "/repo",
				mainSessionSummary: { agentId, startedAt: 1 } as RuntimeTaskSessionSummary,
				existingTaskConversationSessionSummaries: [],
			});
			expect(selection.forkRejectionReason).toBeTruthy();
			expect(selection.mainSessionNativeConversationSessionId).toBeUndefined();
		},
	);
});
