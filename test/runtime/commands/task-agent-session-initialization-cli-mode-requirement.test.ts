import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTaskCommand } from "../../../src/commands/task";
import {
	parseAgentSessionInitializationIdCliOption,
	parseAgentSessionInitializationModeCliOption,
} from "../../../src/core/task-card-field-patch-resolution";

const harness = vi.hoisted(() => ({
	updateTaskCardFieldValuesRequests: [] as unknown[],
	workspaceBoardMutationRequests: [] as unknown[],
	resolveTaskCreateEffectiveSettingsRequests: [] as unknown[],
}));

vi.mock("@trpc/client", () => ({
	createTRPCProxyClient: () => ({
		projects: {
			add: {
				mutate: async () => {
					throw new Error("任务命令不能调用 projects.add");
				},
			},
		},
		workspace: {
			applyKanbanCliTaskBoardMutation: {
				mutate: async (input: unknown) => {
					harness.workspaceBoardMutationRequests.push(input);
					return {
						kanbanCliTaskBoardMutationKind: "create_backlog_task_card",
						createdBacklogTaskCard: {
							id: "task-created-1",
							title: "任务一",
							prompt: "prompt",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: 1,
							updatedAt: 2,
						},
					};
				},
			},
		},
		taskCardAction: {
			updateTaskCardFieldValues: {
				mutate: async (input: unknown) => {
					harness.updateTaskCardFieldValuesRequests.push(input);
					return {
						taskCardSnapshotAfterAction: {
							taskCard: {
								id: "task-1",
								title: "任务一",
								prompt: "prompt",
								startInPlanMode: false,
								baseRef: "main",
								createdAt: 1,
								updatedAt: 2,
							},
							boardColumnIdContainingTaskCard: "backlog",
							taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
						},
					};
				},
			},
		},
	}),
	httpBatchLink: () => ({}),
	splitLink: () => ({}),
}));

vi.mock("../../../src/commands/task-create-effective-settings-resolution.js", () => ({
	resolveTaskCreateEffectiveSettings: async (input: {
		requested: { agentId?: string; startInPlanMode?: boolean };
	}) => {
		harness.resolveTaskCreateEffectiveSettingsRequests.push(input);
		return {
			resolvedSettings: {
				effectiveAgentId: { value: input.requested.agentId ?? "antigravity", source: "cli_explicit" },
				startInPlanMode: { value: input.requested.startInPlanMode ?? false, source: "cli_explicit" },
				requestedTaskAgentPermissionMode: {
					value: "bypass_all_permission_prompts",
					source: "workspace_config_default",
				},
				effectiveTaskAgentPermissionMode: {
					value: "bypass_all_permission_prompts",
					source: "workspace_config_default",
				},
				modelId: { value: null, source: "agent_default_configuration" },
				baseRef: { value: "main", source: "repository_default_branch" },
				worktreeMode: { value: "branch", source: "default" },
			},
			baseRefResolution: { provenance: "repository_default_branch" },
			resolvedSettingsFingerprint: "fp-test",
			warnings: [],
			needsAttention: false,
		};
	},
}));

vi.mock("../../../src/config/runtime-config.js", () => ({
	loadRuntimeConfig: async () => ({
		selectedAgentId: "antigravity",
		ompAgentSessionTransportForNewTasks: "pty_terminal",
	}),
}));

vi.mock("../../../src/state/registered-workspace-invocation-context.js", () => ({
	resolveRegisteredWorkspaceInvocationContext: async () => ({
		repoPath: "/fake/repo",
		workspaceId: "workspace-1",
		git: {
			currentBranch: "main",
			defaultBranch: "main",
			branches: ["main"],
		},
	}),
}));

vi.mock("../../../src/state/workspace-state.js", () => ({
	detectGitRepositoryInfo: vi.fn(async () => ({
		currentBranch: "main",
		defaultBranch: "main",
		branches: ["main"],
	})),
	getTaskWorktreesHomePath: vi.fn(() => "/fake/worktrees"),
	loadWorkspaceBoardById: vi.fn(async () => ({ columns: [] })),
	loadWorkspaceContext: async () => ({ repoPath: "/fake/repo", workspaceId: "workspace-1" }),
	mutateWorkspaceState: async () => {
		throw new Error("task commands must not write board.json from the CLI process");
	},
	resolveWorkspacePath: vi.fn(async (path: string) => path),
}));

const SESSION_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

async function runKanbanTaskCli(commandArguments: string[]): Promise<{ exitCode: unknown; output: unknown }> {
	const stdoutChunks: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		stdoutChunks.push(String(chunk));
		return true;
	});
	const program = new Command();
	registerTaskCommand(program);
	await program.parseAsync(["node", "kanban", "task", ...commandArguments]);
	return { exitCode: process.exitCode, output: JSON.parse(stdoutChunks.join("")) };
}

describe("CLI --agent-session-initialization-mode 显式必填与简写解析", () => {
	beforeEach(() => {
		process.exitCode = undefined;
		harness.updateTaskCardFieldValuesRequests.length = 0;
		harness.workspaceBoardMutationRequests.length = 0;
		harness.resolveTaskCreateEffectiveSettingsRequests.length = 0;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = undefined;
	});

	it("支持规范枚举值与大小写不敏感简写 resume / fork，拒绝非法值与 Object.prototype 属性名", () => {
		expect(parseAgentSessionInitializationModeCliOption(undefined)).toBeUndefined();
		expect(parseAgentSessionInitializationModeCliOption("resume_existing_session")).toBe("resume_existing_session");
		expect(parseAgentSessionInitializationModeCliOption("fork_existing_session")).toBe("fork_existing_session");
		expect(parseAgentSessionInitializationModeCliOption("resume")).toBe("resume_existing_session");
		expect(parseAgentSessionInitializationModeCliOption("FORK")).toBe("fork_existing_session");
		expect(parseAgentSessionInitializationModeCliOption("  Resume  ")).toBe("resume_existing_session");
		expect(() => parseAgentSessionInitializationModeCliOption("clone")).toThrow(
			/Invalid --agent-session-initialization-mode "clone"/,
		);
		expect(() => parseAgentSessionInitializationModeCliOption("constructor")).toThrow(
			/Invalid --agent-session-initialization-mode "constructor"/,
		);
		expect(() => parseAgentSessionInitializationModeCliOption("toString")).toThrow(
			/Invalid --agent-session-initialization-mode "toString"/,
		);
		expect(() => parseAgentSessionInitializationModeCliOption("__proto__")).toThrow(
			/Invalid --agent-session-initialization-mode "__proto__"/,
		);
	});

	it("空白 --agent-session-initialization-id 显式报错，绝不静默忽略或伪装成 inherit 清除", () => {
		expect(parseAgentSessionInitializationIdCliOption(undefined, { allowInherit: false })).toBeUndefined();
		expect(parseAgentSessionInitializationIdCliOption("inherit", { allowInherit: true })).toBeNull();
		expect(parseAgentSessionInitializationIdCliOption(`  ${SESSION_UUID}  `, { allowInherit: false })).toBe(
			SESSION_UUID,
		);
		expect(() => parseAgentSessionInitializationIdCliOption("", { allowInherit: false })).toThrow(
			/--agent-session-initialization-id cannot be empty/,
		);
		expect(() => parseAgentSessionInitializationIdCliOption("   ", { allowInherit: true })).toThrow(
			/--agent-session-initialization-id cannot be empty/,
		);
	});

	it("task create 与 task update 的 --help 均说明显式 mode、简写、Resume/Fork 语义与 Cursor 复制副本行为", () => {
		const program = new Command();
		registerTaskCommand(program);
		const taskCommand = program.commands.find((cmd) => cmd.name() === "task");
		const createHelp = taskCommand?.commands.find((cmd) => cmd.name() === "create")?.helpInformation() ?? "";
		const updateHelp = taskCommand?.commands.find((cmd) => cmd.name() === "update")?.helpInformation() ?? "";

		for (const help of [createHelp, updateHelp]) {
			expect(help).toContain("--agent-session-initialization-mode");
			expect(help).toContain("alias: resume");
			expect(help).toContain("alias: fork");
			expect(help).toContain("bring an external session into Kanban");
			expect(help).toContain("branch context into a new independent session");
			expect(help).toContain("copies local chat store on new Cursor worktrees");
		}
	});

	it("task create --preview 缺 mode 时 fail-closed 不解析设置；补齐 fork 后进入真实预览解析链", async () => {
		const missingMode = await runKanbanTaskCli([
			"create",
			"--preview",
			"--agent-id",
			"antigravity",
			"--agent-session-initialization-id",
			SESSION_UUID,
			"--start-in-plan-mode",
			"false",
		]);
		expect(missingMode.exitCode).toBe(1);
		expect(missingMode.output).toEqual({
			ok: false,
			error: expect.stringContaining("--agent-session-initialization-mode"),
		});
		expect(harness.resolveTaskCreateEffectiveSettingsRequests).toHaveLength(0);
		expect(harness.workspaceBoardMutationRequests).toHaveLength(0);

		process.exitCode = undefined;
		const validPreview = await runKanbanTaskCli([
			"create",
			"--preview",
			"--agent-id",
			"antigravity",
			"--agent-session-initialization-id",
			SESSION_UUID,
			"--agent-session-initialization-mode",
			"fork",
			"--start-in-plan-mode",
			"false",
		]);
		expect(validPreview.exitCode).toBeUndefined();
		expect(harness.resolveTaskCreateEffectiveSettingsRequests).toHaveLength(1);
		expect(harness.resolveTaskCreateEffectiveSettingsRequests[0]).toMatchObject({
			requested: {
				taskAgentSessionInitialization: {
					sourceAgentId: "antigravity",
					sourceSessionId: SESSION_UUID,
					sourceSessionReuseMode: "fork_existing_session",
				},
			},
		});
		expect(harness.workspaceBoardMutationRequests).toHaveLength(0);
	});

	it("task create / task update 显式传入空白 --agent-session-initialization-id 时 fail-closed，不建卡也不清除旧绑定", async () => {
		const emptyCreate = await runKanbanTaskCli([
			"create",
			"--preview",
			"--prompt",
			"Normal task",
			"--agent-id",
			"antigravity",
			"--agent-session-initialization-id",
			"   ",
			"--start-in-plan-mode",
			"false",
		]);
		expect(emptyCreate.exitCode).toBe(1);
		expect(emptyCreate.output).toEqual({
			ok: false,
			error: expect.stringContaining("--agent-session-initialization-id cannot be empty"),
		});
		expect(harness.resolveTaskCreateEffectiveSettingsRequests).toHaveLength(0);

		process.exitCode = undefined;
		const emptyUpdate = await runKanbanTaskCli([
			"update",
			"--task-id",
			"task-1",
			"--agent-session-initialization-id",
			"",
		]);
		expect(emptyUpdate.exitCode).toBe(1);
		expect(emptyUpdate.output).toEqual({
			ok: false,
			error: expect.stringContaining("--agent-session-initialization-id cannot be empty"),
		});
		expect(harness.updateTaskCardFieldValuesRequests).toHaveLength(0);
	});

	it("task update 传入 --agent-session-initialization-id 缺 mode 或非法 mode constructor 时发请求前即 fail-closed", async () => {
		const missingMode = await runKanbanTaskCli([
			"update",
			"--task-id",
			"task-1",
			"--agent-id",
			"claude",
			"--agent-session-initialization-id",
			SESSION_UUID,
		]);
		expect(missingMode.exitCode).toBe(1);
		expect(missingMode.output).toEqual({
			ok: false,
			error: expect.stringContaining("--agent-session-initialization-mode"),
		});
		expect(harness.updateTaskCardFieldValuesRequests).toHaveLength(0);

		process.exitCode = undefined;
		const protoMode = await runKanbanTaskCli([
			"update",
			"--task-id",
			"task-1",
			"--title",
			"Renamed",
			"--agent-session-initialization-mode",
			"constructor",
		]);
		expect(protoMode.exitCode).toBe(1);
		expect(protoMode.output).toEqual({
			ok: false,
			error: expect.stringContaining('Invalid --agent-session-initialization-mode "constructor"'),
		});
		expect(harness.updateTaskCardFieldValuesRequests).toHaveLength(0);
	});

	it("task update 支持使用 CLI 简写 fork / resume 与 inherit 清除初始化", async () => {
		const forkUpdate = await runKanbanTaskCli([
			"update",
			"--task-id",
			"task-1",
			"--agent-id",
			"antigravity",
			"--agent-session-initialization-id",
			SESSION_UUID,
			"--agent-session-initialization-mode",
			"fork",
		]);
		expect(forkUpdate.exitCode).toBeUndefined();
		expect(harness.updateTaskCardFieldValuesRequests).toHaveLength(1);
		expect(harness.updateTaskCardFieldValuesRequests[0]).toMatchObject({
			taskId: "task-1",
			taskCardFieldUpdate: {
				kanbanCliTaskCardFieldUpdateRawInput: {
					agentId: "antigravity",
					taskAgentSessionInitializationId: SESSION_UUID,
					taskAgentSessionInitializationMode: "fork_existing_session",
				},
			},
		});

		const inheritClear = await runKanbanTaskCli([
			"update",
			"--task-id",
			"task-1",
			"--agent-session-initialization-id",
			"inherit",
		]);
		expect(inheritClear.exitCode).toBeUndefined();
		expect(harness.updateTaskCardFieldValuesRequests).toHaveLength(2);
		expect(harness.updateTaskCardFieldValuesRequests[1]).toMatchObject({
			taskCardFieldUpdate: {
				kanbanCliTaskCardFieldUpdateRawInput: {
					taskAgentSessionInitializationId: null,
					taskAgentSessionInitializationMode: undefined,
				},
			},
		});
	});
});
