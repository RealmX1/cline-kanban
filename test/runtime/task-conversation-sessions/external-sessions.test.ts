import { describe, expect, it } from "vitest";
import { externalSessionAction } from "../../../src/core/api-contract";
import { resolveExternalAccess } from "../../../src/task-conversation-sessions/external-sessions";

const peer = {
	action: "create",
	key: "claim",
	taskId: "task",
	incarnation: 1,
	executionInstance: "ws-a",
	agent: "claude",
	prompt: "修改文件",
	role: "task_collaborator",
	context: "fresh",
	plan: false,
} as const;

describe("远程侧会话权限", () => {
	it("By the way、Plan 和严格询问不提升为 Peer", () => {
		expect(resolveExternalAccess(peer)).toBe("peer");
		expect(resolveExternalAccess({ ...peer, role: "by_the_way" })).toBe("discussion");
		expect(resolveExternalAccess({ ...peer, plan: true })).toBe("discussion");
		expect(resolveExternalAccess({ ...peer, permission: "ask_for_every_tool_use" })).toBe("discussion");
		expect(resolveExternalAccess(peer, "ask_for_every_tool_use")).toBe("discussion");
	});
	it("允许远端只读委派，拒绝远端隔离写及其他宿主", () => {
		expect(resolveExternalAccess({ ...peer, role: "read" })).toBe("read");
		expect(() => resolveExternalAccess({ ...peer, role: "isolated-write" })).toThrow("跨机写入");
		expect(() => resolveExternalAccess({ ...peer, agent: "codex" })).toThrow("Claude");
		expect(() => resolveExternalAccess({ ...peer, executionInstance: "local" })).toThrow("本机");
	});
	it("不能将宿主路径、身份或权限覆盖带入续接请求", () => {
		expect(externalSessionAction.parse({ ...peer, action: "continue", id: "prior", cwd: "/outside" })).toEqual({
			action: "continue",
			id: "prior",
			taskId: "task",
			incarnation: 1,
			prompt: "修改文件",
		});
		expect(externalSessionAction.safeParse({ ...peer, context: "current_main" }).success).toBe(false);
	});
});
