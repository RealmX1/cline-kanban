import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RuntimeBoardCard, runtimeTaskSessionSummarySchema } from "../../src/core/api-contract";
import { readSystemPromptEditor } from "../../src/prompts/agent-system-prompt-editor-query";
import { saveSystemPromptSetting } from "../../src/prompts/agent-system-prompt-settings";
import { loadPersistedWorkspaceStateById } from "../../src/state/workspace-state";
import { getTaskWorktreePath } from "../../src/workspace/task-worktree";
import { createTempDir } from "../utilities/temp-dir";

vi.mock("../../src/state/workspace-state", async (importOriginal) => ({
	...(await importOriginal<object>()),
	loadPersistedWorkspaceStateById: vi.fn(),
}));
vi.mock("../../src/prompts/inter-work-unit-relation-neighborhood-append-system-prompt", () => ({
	resolveInterWorkUnitRelationNeighborhoodSessionStartInjection: async () => null,
}));

const task = { taskId: "abc12", createdAt: 42, conversationSessionId: "abc12" };
let directory: ReturnType<typeof createTempDir>;
let scope: { workspaceId: string; workspacePath: string };

beforeEach(() => {
	directory = createTempDir("system-prompt-preview-");
	vi.stubEnv("HOME", directory.path);
	vi.stubEnv("CODEX_HOME", join(directory.path, ".codex"));
	vi.stubEnv("OMP_PROFILE", undefined);
	vi.stubEnv("PI_PROFILE", undefined);
	vi.stubEnv("PI_CONFIG_DIR", ".omp");
	vi.stubEnv("PI_CODING_AGENT_DIR", undefined);
	scope = { workspaceId: "isolated-preview", workspacePath: join(directory.path, "repository") };
	mkdirSync(scope.workspacePath);
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.clearAllMocks();
	directory.cleanup();
});

function persistCardFixture(
	cardPatch: Partial<RuntimeBoardCard> = {},
	summary?: ReturnType<typeof runtimeTaskSessionSummarySchema.parse>,
) {
	vi.mocked(loadPersistedWorkspaceStateById).mockResolvedValue({
		workspaceId: scope.workspaceId,
		statePath: directory.path,
		revision: 1,
		board: {
			columns: [
				{
					id: "backlog",
					title: "Backlog",
					cards: [
						{
							id: task.taskId,
							title: "Preview fixture",
							prompt: "",
							startInPlanMode: false,
							baseRef: "main",
							createdAt: task.createdAt,
							updatedAt: task.createdAt,
							...cardPatch,
						},
					],
				},
			],
		},
		sessions: summary ? { [task.conversationSessionId]: summary } : {},
	});
}

function addOmpSystemFile(root: string) {
	mkdirSync(root, { recursive: true });
	const file = join(root, "SYSTEM.md");
	writeFileSync(file, "Native fixture");
	return file;
}

describe("系统提示词的新会话预览", () => {
	it.each([
		["codex", "-c developer_instructions", "看板指导", false],
		["codex", "-c developer_instructions", "续接时的显式值", true],
		["codex", "config.toml · developer_instructions", "看板指导", true],
		["omp", "Oh My Pi 原生文件 /fixture/APPEND_SYSTEM.md", null, true],
	] as const)("按启动快照判断 %s 的追加覆盖 %s %s", async (harness, source, text, expected) => {
		persistCardFixture(
			{ worktreeMode: "inplace", baseRef: "" },
			runtimeTaskSessionSummarySchema.parse({
				taskId: task.conversationSessionId,
				agentId: harness,
				workspacePath: scope.workspacePath,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: 0,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				taskConversationMode: "operational",
				sessionSystemPromptSnapshot: {
					harness,
					kanbanGuidance: "看板指导",
					guidanceTemplate: "看板指导",
					usesCustomGuidance: true,
					extraAppend: null,
					generatedGuidance: [],
					base: { status: "unrecorded", source: null, text: null },
					append: { status: "handed_to_harness", source, text },
					replayNativeBase: null,
					replayCodexExplicitAppend: null,
				},
			}),
		);
		const result = await readSystemPromptEditor({ harness, task }, scope);
		expect(result.recordedLaunch?.append.source).toBe(source);
		expect(Boolean(result.recordedLaunch?.explicitAppendOverride)).toBe(expected);
	});

	it("checks only global native sources when opened from instance settings", async () => {
		vi.spyOn(process, "cwd").mockReturnValue(scope.workspacePath);
		try {
			addOmpSystemFile(join(scope.workspacePath, ".omp"));
			const settings = await readSystemPromptEditor({
				harness: "omp",
				draft: { layer: "nativeBase", value: "Settings base" },
			});
			expect(settings.nextLaunch).toMatchObject({ nativeBase: "Settings base", explicitBaseSource: null });
			const globalSystem = addOmpSystemFile(join(directory.path, ".omp", "agent"));
			const withGlobalSource = await readSystemPromptEditor({ harness: "omp" });
			expect(withGlobalSource.nextLaunch.explicitBaseSource).toBe(globalSystem);
		} finally {
			vi.mocked(process.cwd).mockRestore();
		}
	});

	it("reads the repository as a source for an unmaterialized worktree without creating it", async () => {
		persistCardFixture();
		const repositorySystem = addOmpSystemFile(join(scope.workspacePath, ".omp"));
		const plannedWorktree = getTaskWorktreePath(scope.workspacePath, task.taskId);
		const preview = await readSystemPromptEditor(
			{ harness: "omp", task, draft: { layer: "taskGuidance", value: "{{workspacePath}}" } },
			scope,
		);
		expect(preview.nextLaunch).toMatchObject({
			explicitBaseSource: repositorySystem,
			kanbanGuidance: plannedWorktree,
		});
		expect(existsSync(plannedWorktree)).toBe(false);
		const worktreeSystem = addOmpSystemFile(join(plannedWorktree, ".omp"));
		const materialized = await readSystemPromptEditor({ harness: "omp", task }, scope);
		expect(materialized.nextLaunch.explicitBaseSource).toBe(worktreeSystem);
	});

	it("previews default Oh My Pi guidance alongside a native append file", async () => {
		persistCardFixture({ worktreeMode: "inplace" });
		const ompDirectory = join(scope.workspacePath, ".omp");
		mkdirSync(ompDirectory);
		const appendFile = join(ompDirectory, "APPEND_SYSTEM.md");
		writeFileSync(appendFile, "Native append");

		const defaultGuidance = await readSystemPromptEditor(
			{ harness: "omp", task, draft: { layer: "nativeBase", value: "Customized base" } },
			scope,
		);
		expect(defaultGuidance.nextLaunch).toMatchObject({
			kanbanGuidance: expect.any(String),
			nativeBase: "Customized base",
			explicitAppendSource: appendFile,
		});
		const customGuidance = await readSystemPromptEditor(
			{ harness: "omp", task, draft: { layer: "extraAppend", value: "Customized append" } },
			scope,
		);
		expect(customGuidance.nextLaunch).toMatchObject({
			kanbanGuidance: null,
			extraAppend: null,
			explicitAppendSource: appendFile,
		});
	});

	it("uses the card's current conversation mode for a new launch and respects Codex's explicit append", async () => {
		persistCardFixture(
			{ taskConversationMode: "exploratory", worktreeMode: "inplace", baseRef: "" },
			runtimeTaskSessionSummarySchema.parse({
				taskId: task.conversationSessionId,
				agentId: "codex",
				workspacePath: scope.workspacePath,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: 0,
				lastHookAt: null,
				latestHookActivity: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				taskConversationMode: "operational",
			}),
		);
		await saveSystemPromptSetting({
			harness: "codex",
			layer: "extraAppend",
			expectedValue: null,
			value: "Kanban extra",
		});
		const fresh = await readSystemPromptEditor({ harness: "codex", task }, scope);
		expect(fresh.nextLaunch.generatedGuidance).toEqual([expect.objectContaining({ title: "探索模式" })]);
		expect(fresh.nextLaunch.extraAppend).toBe("Kanban extra");

		const configFile = join(directory.path, ".codex", "config.toml");
		mkdirSync(join(directory.path, ".codex"));
		writeFileSync(configFile, 'developer_instructions = "Native developer"');
		const overridden = await readSystemPromptEditor({ harness: "codex", task }, scope);
		expect(overridden.nextLaunch).toMatchObject({
			explicitAppendSource: `${configFile} · developer_instructions`,
			kanbanGuidance: null,
			generatedGuidance: [],
			extraAppend: null,
		});
		expect(overridden.settings.extraAppend).toBe("Kanban extra");
	});

	it("保存现用指导时原样保留旧侧栏配置，不能编辑或注入旧值", async () => {
		const settingsRoot = join(directory.path, ".cline", "kanban", "agent-system-prompts");
		mkdirSync(settingsRoot, { recursive: true });
		const sidebarGuidance = "retired-sidebar-only";
		writeFileSync(
			join(settingsRoot, "codex.json"),
			JSON.stringify({
				revision: 1,
				taskGuidance: "task-only",
				extraAppend: null,
				sidebarGuidance,
				nativeBase: null,
			}),
		);
		await expect(
			saveSystemPromptSetting({
				harness: "codex",
				layer: "sidebarGuidance",
				expectedValue: sidebarGuidance,
				value: null,
			}),
		).rejects.toThrow();
		await saveSystemPromptSetting({ harness: "codex", layer: "extraAppend", expectedValue: null, value: "extra" });
		const editor = await readSystemPromptEditor({ harness: "codex" });
		expect(editor.settings.sidebarGuidance).toBe(sidebarGuidance);
		expect(editor.templates).not.toHaveProperty("sidebarGuidance");
		expect(editor.nextLaunch.kanbanGuidance).toBe("task-only");
		expect(JSON.stringify(editor.nextLaunch)).not.toContain(sidebarGuidance);
	});

	it("keeps excessive Codex settings editable and validates the combined encoded draft", async () => {
		const settingsRoot = join(directory.path, ".cline", "kanban", "agent-system-prompts");
		mkdirSync(settingsRoot, { recursive: true });
		const longText = String.fromCharCode(1).repeat(10_000);
		writeFileSync(
			join(settingsRoot, "codex.json"),
			JSON.stringify({
				revision: 1,
				taskGuidance: longText,
				extraAppend: longText,
				sidebarGuidance: null,
				nativeBase: null,
			}),
		);
		const read = await readSystemPromptEditor({ harness: "codex" });
		expect(read.settings.extraAppend).toBe(longText);
		expect(read.nextLaunch.configurationError).toContain("容量");
		await expect(
			readSystemPromptEditor({ harness: "codex", draft: { layer: "extraAppend", value: longText } }),
		).rejects.toThrow("容量");
		const shortened = await readSystemPromptEditor({
			harness: "codex",
			draft: { layer: "extraAppend", value: "简短追加" },
		});
		expect(shortened.nextLaunch.configurationError).toBeUndefined();
	});

	it("previews Antigravity templates and custom append while keeping nativeBase null", async () => {
		persistCardFixture({ worktreeMode: "inplace" });
		await saveSystemPromptSetting({
			harness: "antigravity",
			layer: "taskGuidance",
			expectedValue: null,
			value: "AG {{taskId}} @ {{workspacePath}}",
		});
		await saveSystemPromptSetting({
			harness: "antigravity",
			layer: "extraAppend",
			expectedValue: null,
			value: "附加要求",
		});
		const preview = await readSystemPromptEditor(
			{
				harness: "antigravity",
				task,
				draft: { layer: "nativeBase", value: "不应生效的基础提示词" },
			},
			scope,
		);
		expect(preview.settings).toMatchObject({
			taskGuidance: "AG {{taskId}} @ {{workspacePath}}",
			extraAppend: "附加要求",
			nativeBase: null,
		});
		expect(preview.nextLaunch).toMatchObject({
			kanbanGuidance: `AG ${task.taskId} @ ${scope.workspacePath}`,
			extraAppend: "附加要求",
			nativeBase: null,
			explicitBaseSource: null,
			explicitAppendSource: null,
		});
	});
});
