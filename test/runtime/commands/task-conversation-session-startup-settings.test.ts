import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TRPCClient } from "@trpc/client";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerTaskConversationSessionCommands } from "../../../src/commands/task-conversation-session";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

async function run(argumentsAfterCreate: string[], workspace = "workspace") {
	const create = vi.fn(async () => ({ ok: true }));
	const remote = vi.fn(async (input: { action: string }) =>
		input.action === "targets" ? { action: "targets", defaultTarget: "ws-a" } : { action: "create" },
	);
	const preview = vi.fn(async () => ({ ok: true }));
	const resolveWorkspace = vi.fn(async () => workspace);
	const createClient = vi.fn(
		() =>
			({
				runtime: {
					createTaskConversationSession: { mutate: create },
					updateExternalDelegation: { mutate: remote },
					externalDelegation: { query: remote },
					previewTaskConversationSession: { query: preview },
				},
			}) as unknown as TRPCClient<RuntimeAppRouter>,
	);
	let error: unknown;
	const command = new Command();
	registerTaskConversationSessionCommands(command, {
		resolveWorkspace,
		createClient,
		run: async (handler) => {
			try {
				await handler();
			} catch (cause) {
				error = cause;
			}
		},
	});
	await command.parseAsync([
		"node",
		"kanban",
		"conversation-session",
		"create",
		"--task-id",
		"abcde",
		...(argumentsAfterCreate.includes("--request-file")
			? []
			: ["--role", "task_collaborator", "--reason", "验证共享设置", "--idempotency-key", "stable"]),
		...argumentsAfterCreate,
	]);
	return { remote, create, preview, resolveWorkspace, createClient, error };
}
describe("侧会话 CLI 的显式 Plan 门禁", () => {
	it("缺参零副作用，在解析项目及建立客户端前明确报错", async () => {
		const result = await run([]);
		expect(String(result.error)).toContain("--start-in-plan-mode");
		expect(result.resolveWorkspace).not.toHaveBeenCalled();
		expect(result.createClient).not.toHaveBeenCalled();
		expect(result.create).not.toHaveBeenCalled();
	});
	it("显式 false、模型与权限保持独立，预览不调用创建", async () => {
		const result = await run([
			"--start-in-plan-mode",
			"false",
			"--model",
			"selected-model",
			"--task-agent-permission-mode",
			"bypass_all_permission_prompts",
			"--preview",
		]);
		expect(result.error).toBeUndefined();
		expect(result.create).not.toHaveBeenCalled();
		expect(result.preview).toHaveBeenCalledWith(
			expect.objectContaining({
				startInPlanMode: false,
				modelId: "selected-model",
				taskAgentPermissionMode: "bypass_all_permission_prompts",
			}),
		);
	});
});
describe("跨设备侧会话 CLI", () => {
	it("显式设备绑定新上下文，不调用本机创建入口", async () => {
		const result = await run([
			"--start-in-plan-mode",
			"true",
			"--execution-instance",
			"ws-a",
			"--message",
			"审阅本卡",
		]);
		expect(result.error).toBeUndefined();
		expect(result.create).not.toHaveBeenCalled();
		expect(result.remote).toHaveBeenCalledWith(
			expect.objectContaining({
				action: "create",
				executionInstance: "ws-a",
				agent: "claude",
				context: "fresh",
				role: "task_collaborator",
				plan: true,
				prompt: "审阅本卡",
			}),
		);
	});
	it("远程原生复刻和非 Claude 不得退到本机", async () => {
		for (const flags of [
			["--agent", "codex"],
			["--context-source", "current_main"],
		]) {
			const result = await run(["--start-in-plan-mode", "false", "--execution-instance", "ws-a", ...flags]);
			expect(result.error).toBeInstanceOf(Error);
			expect(result.create).not.toHaveBeenCalled();
			expect(result.remote).not.toHaveBeenCalled();
		}
	});
	it("显式 local 维持原入口", async () => {
		const result = await run(["--start-in-plan-mode", "false", "--execution-instance", "local"]);
		expect(result.error).toBeUndefined();
		expect(result.remote).not.toHaveBeenCalled();
		expect(result.create).toHaveBeenCalledOnce();
	});
});
it("Claude 默认设备来自原实例，未指定上下文时采用 fresh", async () => {
	const result = await run(["--agent", "claude", "--start-in-plan-mode", "false", "--message", "讨论"]);
	expect(result.error).toBeUndefined();
	expect(result.remote).toHaveBeenLastCalledWith(
		expect.objectContaining({ action: "create", executionInstance: "ws-a", context: "fresh" }),
	);
	expect(result.create).not.toHaveBeenCalled();
});
it("冻结请求文件可指定设备，冲突和空首条消息拒绝", async () => {
	const directory = createTempDir("remote-side-session-");
	try {
		const path = join(directory.path, "request.json");
		writeFileSync(
			path,
			JSON.stringify({
				taskId: "abcde",
				sessionRole: "by_the_way",
				initialMessage: "讨论",
				idempotencyKey: "frozen",
				executionInstance: "ws-a",
				startInPlanMode: false,
				creationReason: "讨论",
			}),
		);
		const result = await run(["--request-file", path]);
		expect(result.error).toBeUndefined();
		expect(result.remote).toHaveBeenCalledWith(
			expect.objectContaining({ executionInstance: "ws-a", context: "fresh", key: "frozen" }),
		);
		expect((await run(["--request-file", path, "--execution-instance", "local"])).error).toBeInstanceOf(Error);
		expect((await run(["--execution-instance", "ws-a", "--start-in-plan-mode", "true"])).error).toBeInstanceOf(Error);
	} finally {
		directory.cleanup();
	}
});
it("在对端实例的任务上创建 Claude 会话不查询本地默认委派设备", async () => {
	const result = await run(
		["--agent", "claude", "--start-in-plan-mode", "false", "--message", "检查"],
		"abcdefghijkl~project",
	);
	expect(result.error).toBeUndefined();
	expect(result.remote).not.toHaveBeenCalled();
	expect(result.create).toHaveBeenCalledOnce();
});
