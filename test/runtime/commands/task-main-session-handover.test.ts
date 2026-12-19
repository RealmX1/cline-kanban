import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TRPCClient } from "@trpc/client";
import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activatePeerInstanceTaskTargetFromCommandOptions,
	resetActivePeerInstanceTaskTargetForTest,
} from "../../../src/commands/peer-instance-task-target";
import { registerTaskMainSessionHandoverCommands } from "../../../src/commands/task-main-session-handover";
import type { RuntimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

async function runHandoverCli(argumentsAfterMainSessionHandover: string[]) {
	const prepare = vi.fn(async () => ({
		mainTaskConversationSessionId: "task-1",
		codexPeerTaskConversationSessionIds: [],
		busyTaskConversationSessionIds: [],
		material: {},
	}));
	const request = vi.fn(async (_input: unknown) => ({
		record: { handoverId: VALID_UUID, status: "waiting_for_sessions_to_stop" },
	}));
	const getStatus = vi.fn(async () => ({ record: null }));
	const cancel = vi.fn(async () => ({ record: { handoverId: VALID_UUID, status: "cancelled" } }));
	const retry = vi.fn(async () => ({ record: { handoverId: VALID_UUID, status: "waiting_for_sessions_to_stop" } }));
	const resolveWorkspace = vi.fn(async () => "workspace-1");
	const createClient = vi.fn(
		() =>
			({
				runtime: {
					prepareTaskMainSessionHandover: { query: prepare },
					requestTaskMainSessionHandover: { mutate: request },
					getTaskMainSessionHandoverStatus: { query: getStatus },
					cancelTaskMainSessionHandover: { mutate: cancel },
					retryTaskMainSessionHandover: { mutate: retry },
				},
			}) as unknown as TRPCClient<RuntimeAppRouter>,
	);
	let error: unknown;
	let output: Record<string, unknown> | undefined;
	const command = new Command();
	registerTaskMainSessionHandoverCommands(command, {
		resolveWorkspace,
		createClient,
		run: async (handler) => {
			try {
				output = await handler();
			} catch (cause) {
				error = cause;
			}
		},
	});
	await command.parseAsync(["node", "kanban", "main-session-handover", ...argumentsAfterMainSessionHandover]);
	return { prepare, request, getStatus, cancel, retry, resolveWorkspace, createClient, error, output, command };
}

afterEach(() => {
	resetActivePeerInstanceTaskTargetForTest();
});

describe("main-session-handover CLI 子命令族", () => {
	it("主命令与 5 个子命令的 --help 均包含清晰用法与安全护栏说明", () => {
		const root = new Command();
		registerTaskMainSessionHandoverCommands(root, {
			resolveWorkspace: vi.fn(async () => "ws"),
			createClient: vi.fn(() => ({}) as unknown as TRPCClient<RuntimeAppRouter>),
			run: vi.fn(async () => {}),
		});
		const handover = root.commands.find((cmd) => cmd.name() === "main-session-handover");
		expect(handover).toBeDefined();
		const mainHelp = handover?.helpInformation() ?? "";
		expect(mainHelp).toContain("prepare");
		expect(mainHelp).toContain("request");
		expect(mainHelp).toContain("status");
		expect(mainHelp).toContain("cancel");
		expect(mainHelp).toContain("retry");

		const requestCmd = handover?.commands.find((cmd) => cmd.name() === "request");
		const requestHelp = requestCmd?.helpInformation() ?? "";
		expect(requestHelp).toContain("--expected-main-session-id");
		expect(requestHelp).toContain("--request-id");
		expect(requestHelp).toContain("--start-in-plan-mode");
		expect(requestHelp).toContain("--model");
		expect(requestHelp).not.toContain("clean_switch_without_prompt");
		expect(requestHelp).not.toContain("interrupt_blocking_sessions");
	});

	it("prepare / status / cancel / retry 正常调用底层 tRPC 过程且要求显式 --task-id", async () => {
		const prep = await runHandoverCli(["prepare", "--task-id", "task-1", "--project-path", "/repo"]);
		expect(prep.error).toBeUndefined();
		expect(prep.resolveWorkspace).toHaveBeenCalledWith("/repo");
		expect(prep.prepare).toHaveBeenCalledWith({ taskId: "task-1" });
		expect(prep.output).toMatchObject({ ok: true, mainTaskConversationSessionId: "task-1" });

		const stat = await runHandoverCli(["status", "--task-id", "task-1"]);
		expect(stat.error).toBeUndefined();
		expect(stat.getStatus).toHaveBeenCalledWith({ taskId: "task-1" });

		const cancelled = await runHandoverCli(["cancel", "--task-id", "task-1", "--expected-handover-id", VALID_UUID]);
		expect(cancelled.error).toBeUndefined();
		expect(cancelled.cancel).toHaveBeenCalledWith({ taskId: "task-1", expectedHandoverId: VALID_UUID });

		const retried = await runHandoverCli(["retry", "--task-id", "task-1", "--expected-handover-id", VALID_UUID]);
		expect(retried.error).toBeUndefined();
		expect(retried.retry).toHaveBeenCalledWith({
			taskId: "task-1",
			expectedHandoverId: VALID_UUID,
			forbidInterruptBlockingSessions: true,
		});

		const retriedDefault = await runHandoverCli(["retry", "--task-id", "task-1"]);
		expect(retriedDefault.error).toBeUndefined();
		expect(retriedDefault.retry).toHaveBeenCalledWith({
			taskId: "task-1",
			forbidInterruptBlockingSessions: true,
		});

		for (const subcommand of ["prepare", "status", "cancel", "retry"]) {
			const missing = await runHandoverCli([subcommand]);
			expect(String(missing.error)).toContain("--task-id");
			expect(missing.resolveWorkspace).not.toHaveBeenCalled();
			expect(missing.createClient).not.toHaveBeenCalled();
		}
	});

	it("request 透传 Codex + --model gpt-6.3-astra、固定 wait_until_ready 并同步 Codex Plan 语义", async () => {
		const temp = createTempDir("handover-cli-notes-");
		try {
			const notesFile = join(temp.path, "notes.txt");
			writeFileSync(notesFile, "来自文件的交接备注");
			const result = await runHandoverCli([
				"request",
				"--task-id",
				"task-1",
				"--expected-main-session-id",
				"session-main-1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--model",
				"gpt-6.3-astra",
				"--start-in-plan-mode",
				"true",
				"--user-context-notes-file",
				notesFile,
				"--plan-reference-path",
				".plan/a.md",
				"--plan-reference-path",
				".plan/b.md",
				"--task-incarnation",
				"1797099519509",
			]);
			expect(result.error).toBeUndefined();
			expect(result.request).toHaveBeenCalledWith({
				taskId: "task-1",
				expectedTaskIncarnationCreatedAtEpochMs: 1797099519509,
				expectedMainTaskConversationSessionId: "session-main-1",
				requestId: VALID_UUID,
				destination: {
					kind: "new_agent_session",
					agentId: "codex",
					contextInheritanceMode: "fresh_context_with_handover_material",
				},
				busySessionHandoverStrategy: "wait_until_ready",
				startNewTargetInPlanMode: true,
				includeCodexPlanPrefix: true,
				modelId: "gpt-6.3-astra",
				userContextNotes: "来自文件的交接备注",
				additionalPlanReferencePaths: [".plan/a.md", ".plan/b.md"],
			});
		} finally {
			temp.cleanup();
		}

		const codexNoPlan = await runHandoverCli([
			"request",
			"--task-id",
			"task-1",
			"--expected-main-session-id",
			"session-main-1",
			"--request-id",
			VALID_UUID,
			"--agent-id",
			"codex",
			"--start-in-plan-mode",
			"false",
		]);
		expect(codexNoPlan.error).toBeUndefined();
		expect(codexNoPlan.request).toHaveBeenCalledWith(
			expect.objectContaining({
				startNewTargetInPlanMode: false,
				includeCodexPlanPrefix: false,
				busySessionHandoverStrategy: "wait_until_ready",
			}),
		);
		expect(codexNoPlan.request.mock.calls[0]?.[0]).not.toHaveProperty("modelId");

		const claudePlan = await runHandoverCli([
			"request",
			"--task-id",
			"task-1",
			"--expected-main-session-id",
			"session-main-1",
			"--request-id",
			VALID_UUID,
			"--agent-id",
			"claude",
			"--start-in-plan-mode",
			"false",
			"--context-inheritance-mode",
			"fork_complete_native_conversation",
		]);
		expect(claudePlan.error).toBeUndefined();
		expect(claudePlan.request).toHaveBeenCalledWith(
			expect.objectContaining({
				destination: {
					kind: "new_agent_session",
					agentId: "claude",
					contextInheritanceMode: "fork_complete_native_conversation",
				},
				startNewTargetInPlanMode: false,
				busySessionHandoverStrategy: "wait_until_ready",
			}),
		);
		expect(claudePlan.request.mock.calls[0]?.[0]).not.toHaveProperty("includeCodexPlanPrefix");

		const existingPeer = await runHandoverCli([
			"request",
			"--task-id",
			"task-1",
			"--expected-main-session-id",
			"session-main-1",
			"--request-id",
			VALID_UUID,
			"--agent-id",
			"codex",
			"--existing-session-id",
			"peer-session-1",
			"--start-in-plan-mode",
			"true",
		]);
		expect(existingPeer.error).toBeUndefined();
		expect(existingPeer.request).toHaveBeenCalledWith({
			taskId: "task-1",
			expectedMainTaskConversationSessionId: "session-main-1",
			requestId: VALID_UUID,
			destination: {
				kind: "existing_agent_session",
				agentId: "codex",
				taskConversationSessionId: "peer-session-1",
			},
			busySessionHandoverStrategy: "wait_until_ready",
			includeCodexPlanPrefix: true,
			userContextNotes: "",
			additionalPlanReferencePaths: [],
		});
	});

	it.each([
		[
			"缺少 --expected-main-session-id",
			["--task-id", "t1", "--request-id", VALID_UUID, "--agent-id", "codex", "--start-in-plan-mode", "true"],
			"--expected-main-session-id",
		],
		[
			"缺少 --request-id",
			["--task-id", "t1", "--expected-main-session-id", "s1", "--agent-id", "codex", "--start-in-plan-mode", "true"],
			"--request-id",
		],
		[
			"非 UUID 的 --request-id",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				"not-a-uuid",
				"--agent-id",
				"codex",
				"--start-in-plan-mode",
				"true",
			],
			"UUID",
		],
		[
			"缺少 --start-in-plan-mode",
			["--task-id", "t1", "--expected-main-session-id", "s1", "--request-id", VALID_UUID, "--agent-id", "codex"],
			"--start-in-plan-mode",
		],
		[
			"非法 --start-in-plan-mode 值",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--start-in-plan-mode",
				"yes",
			],
			"--start-in-plan-mode",
		],
		[
			"不支持模型覆盖的 Agent（antigravity）携带 --model",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"antigravity",
				"--model",
				"gemini-4-neon-high",
				"--start-in-plan-mode",
				"true",
			],
			"不支持",
		],
		[
			"Cursor 使用非法 --model",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"cursor",
				"--model",
				"gpt-6.3-astra",
				"--start-in-plan-mode",
				"true",
			],
			"Cursor",
		],
		[
			"既有 peer 携带 --model",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--existing-session-id",
				"peer-1",
				"--model",
				"gpt-6.3-astra",
				"--start-in-plan-mode",
				"true",
			],
			"--existing-session-id",
		],
		[
			"按原题交接只能由本实例真人网页发起",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--context-inheritance-mode",
				"fresh_context_with_initial_prompt",
				"--start-in-plan-mode",
				"true",
			],
			"--context-inheritance-mode",
		],
		[
			"既有 peer 携带 --context-inheritance-mode",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--existing-session-id",
				"peer-1",
				"--context-inheritance-mode",
				"fork_complete_native_conversation",
				"--start-in-plan-mode",
				"true",
			],
			"--context-inheritance-mode",
		],
		[
			"--user-context-notes 与 --user-context-notes-file 冲突",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"codex",
				"--start-in-plan-mode",
				"true",
				"--user-context-notes",
				"inline",
				"--user-context-notes-file",
				"/tmp/nonexistent",
			],
			"不能同时使用",
		],
		[
			"已退役的 cline agent",
			[
				"--task-id",
				"t1",
				"--expected-main-session-id",
				"s1",
				"--request-id",
				VALID_UUID,
				"--agent-id",
				"cline",
				"--start-in-plan-mode",
				"true",
			],
			"--agent-id",
		],
	])("护栏拒单（%s）零副作用：不解析工作区、不建立客户端、不发出 RPC", async (_label, args, expectedMessage) => {
		const result = await runHandoverCli(["request", ...args]);
		expect(String(result.error)).toContain(expectedMessage);
		expect(result.resolveWorkspace).not.toHaveBeenCalled();
		expect(result.createClient).not.toHaveBeenCalled();
		expect(result.request).not.toHaveBeenCalled();
	});

	it("跨实例 --instance/--project/--expect-task-incarnation 接入且核对与 --task-incarnation 的一致性", async () => {
		const peers = [
			{
				persistentKanbanInstanceId: "peer12345678",
				displayName: "Remote-Mac",
				ingressBaseUrl: "https://remote.local:3485",
				grantId: "grant-1",
				addedAtEpochMs: 1797099500000,
			},
		];
		await activatePeerInstanceTaskTargetFromCommandOptions({
			options: { instance: "Remote-Mac", project: "zhiji", expectTaskIncarnation: "1797099519509" },
			taskSubcommandPath: "main-session-handover request",
			listPairedPeers: async () => peers,
		});

		const okResult = await runHandoverCli([
			"request",
			"--task-id",
			"task-9",
			"--expected-main-session-id",
			"session-9",
			"--request-id",
			VALID_UUID,
			"--agent-id",
			"codex",
			"--model",
			"gpt-6.3-astra",
			"--start-in-plan-mode",
			"true",
		]);
		expect(okResult.error).toBeUndefined();
		expect(okResult.request).toHaveBeenCalledWith(
			expect.objectContaining({
				taskId: "task-9",
				expectedTaskIncarnationCreatedAtEpochMs: 1797099519509,
				modelId: "gpt-6.3-astra",
			}),
		);

		const conflict = await runHandoverCli([
			"request",
			"--task-id",
			"task-9",
			"--expected-main-session-id",
			"session-9",
			"--request-id",
			VALID_UUID,
			"--agent-id",
			"codex",
			"--start-in-plan-mode",
			"true",
			"--task-incarnation",
			"1797099519510",
		]);
		expect(String(conflict.error)).toContain("不一致");
		expect(conflict.resolveWorkspace).not.toHaveBeenCalled();
		expect(conflict.request).not.toHaveBeenCalled();
	});
});
