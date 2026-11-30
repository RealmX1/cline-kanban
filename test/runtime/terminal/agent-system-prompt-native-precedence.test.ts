import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse } from "smol-toml";
import { expect, it, onTestFinished, vi } from "vitest";
import { formatCodexDeveloperInstructionsLaunchArgument } from "../../../src/core/agent-system-prompt-contract";
import { prepareSessionSystemPrompt } from "../../../src/prompts/agent-system-prompt-assembly";
import {
	applyClaudeOrOmpSystemPromptOptions,
	applyCodexSystemPromptOptions,
	getOmpPromptFiles,
	getSystemPromptCliOption,
	readCodexPromptSources,
} from "../../../src/prompts/agent-system-prompt-launch";
import { readSystemPromptSettings, saveSystemPromptSetting } from "../../../src/prompts/agent-system-prompt-settings";
import {
	readOpenCodeExplicitSystemPromptSource,
	resolveOpenCodeSystemPromptOverlay,
} from "../../../src/terminal/opencode-system-prompt";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

function isolatedPromptHome() {
	const home = mkdtempSync(join(tmpdir(), "kanban-prompt-precedence-"));
	vi.stubEnv("HOME", home);
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(home, { recursive: true, force: true });
	});
	return home;
}

function writeText(path: string, text: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
}

it("recognizes prompt options and selectors after continuation and fork flags", () => {
	expect(getSystemPromptCliOption(["-c", "--system-prompt", "Native"], "--system-prompt")).toEqual({
		option: "--system-prompt",
		value: "Native",
	});
	expect(
		getSystemPromptCliOption(["--fork-session", "--resume", "id", "-c"], "--fork-session", "--resume", "-c"),
	).toEqual({ option: "--resume", value: "id" });
	expect(getSystemPromptCliOption(["--prompt", "--resume", "--", "--resume", "other"], "--resume")).toBeUndefined();
});

it("preserves Claude's suppressed default append when inheriting after an explicit base", async () => {
	const cwd = isolatedPromptHome();
	const context = { taskId: "task", cwd, agentId: "claude" } as const;
	const initial = await prepareSessionSystemPrompt(context, { inheritsHistory: false });
	await applyClaudeOrOmpSystemPromptOptions("claude", ["--system-prompt", "Explicit base"], initial);
	const resumed = await prepareSessionSystemPrompt(context, {
		inheritsHistory: true,
		inheritedSnapshot: initial.snapshot,
	});
	const args = ["--continue", "--system-prompt-snapshot", "off"];
	await applyClaudeOrOmpSystemPromptOptions("claude", args, resumed);
	expect(args).not.toContain("--append-system-prompt");
	expect(resumed.snapshot?.append.status).toBe("unrecorded");
});

it("recognizes attached and separated Codex config overrides and respects the end of options", async () => {
	const cwd = isolatedPromptHome();
	const sources = await readCodexPromptSources(
		[
			'-c=developer_instructions="first"',
			'-cmodel_instructions_file="original.md"',
			'--config=developer_instructions="last"',
			"--",
			'-c=model_instructions_file="not-an-option.md"',
		],
		{ HOME: cwd },
		cwd,
	);
	expect(sources).toMatchObject({ append: { value: "last" }, base: { value: "original.md" } });
	expect(
		(await readCodexPromptSources(['-c=developer_instructions="explicit"'], { HOME: cwd }, cwd)).append,
	).toMatchObject({ value: "explicit" });
});

it("finds trusted Codex worktree config via the active profile and main checkout backlink", async () => {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "main" });
	writeText(join(repository.repositoryPath, "README.md"), "fixture");
	repository.commitAllRepositoryFilesAtDate({
		message: "fixture",
		authorAndCommitterIsoDate: "2025-01-01T00:00:00Z",
	});
	const { worktreePath } = repository.createLinkedWorktree({
		worktreeDirectoryName: "linked",
		branchName: "test-linked-worktree",
	});
	const environment = { HOME: fixture.isolatedHomeDirectoryPath };
	const codexHome = join(environment.HOME, ".codex");
	writeText(join(codexHome, "config.toml"), 'developer_instructions = "User fallback"');
	const activeProfile = join(codexHome, "work.config.toml");
	writeText(
		activeProfile,
		`[projects.${JSON.stringify(realpathSync(repository.repositoryPath))}]\ntrust_level = "trusted"\n`,
	);
	writeText(join(worktreePath, ".codex", "config.toml"), 'developer_instructions = "Worktree"');

	const chosen = await readCodexPromptSources(["-pwork"], environment, worktreePath);
	expect(chosen.append).toMatchObject({ value: "Worktree" });
	const unrelated = join(fixture.fixtureRootDirectoryPath, "unregistered");
	writeText(join(unrelated, ".git"), readFileSync(join(worktreePath, ".git"), "utf8"));
	writeText(join(unrelated, ".codex", "config.toml"), 'developer_instructions = "Should not load"');
	expect((await readCodexPromptSources(["--profile=work"], environment, unrelated)).append?.value).toBe(
		"User fallback",
	);
	const nested = join(worktreePath, "nested");
	mkdirSync(nested);
	expect((await readCodexPromptSources(["-pwork"], environment, nested)).append?.value).toBe("Worktree");
	expect(
		(await readCodexPromptSources(["-pwork", "-c=project_root_markers=[]"], environment, nested)).append?.value,
	).toBe("User fallback");
	expect((await readCodexPromptSources(["-pwork"], environment, undefined)).append?.value).toBe("User fallback");
});

it("keeps a Codex native-base replay and the original explicit append across a one-time override", async () => {
	const cwd = isolatedPromptHome();
	const environment = { HOME: cwd };
	const context = { taskId: "task", cwd, agentId: "codex" } as const;
	await saveSystemPromptSetting({
		harness: "codex",
		layer: "nativeBase",
		expectedValue: null,
		value: "Original base",
	});
	const initial = await prepareSessionSystemPrompt(context, { inheritsHistory: false });
	await applyCodexSystemPromptOptions(['-c=developer_instructions="Original append"'], initial, environment, cwd);
	const overridden = await prepareSessionSystemPrompt(context, {
		inheritsHistory: true,
		inheritedSnapshot: initial.snapshot,
	});
	const overrideArgs = [
		"-c",
		'model_instructions_file="temporary.md"',
		"-c",
		'developer_instructions="Temporary append"',
	];
	await applyCodexSystemPromptOptions(overrideArgs, overridden, environment, cwd);
	expect(overridden.snapshot).toMatchObject({
		base: { source: "-c model_instructions_file", text: null },
		append: { text: "Temporary append" },
		replayNativeBase: "Original base",
		replayCodexExplicitAppend: "Original append",
	});

	const final = await prepareSessionSystemPrompt(context, {
		inheritsHistory: true,
		inheritedSnapshot: overridden.snapshot,
	});
	const finalArgs: string[] = [];
	await applyCodexSystemPromptOptions(finalArgs, final, environment, cwd);
	expect(finalArgs).toContain('developer_instructions="Original append"');
	expect(final.snapshot).toMatchObject({ base: { text: "Original base" }, append: { text: "Original append" } });
});

it("preserves exact Codex instructions using a compact TOML literal when ordinary escaping cannot fit", () => {
	const instructions = `\n${"\\\n".repeat(33_000)}last''`;
	const argument = formatCodexDeveloperInstructionsLaunchArgument(instructions);
	expect(argument.startsWith("developer_instructions='''\n")).toBe(true);
	expect(parse(argument).developer_instructions).toBe(instructions);
	expect(() => formatCodexDeveloperInstructionsLaunchArgument("中".repeat(37_000))).toThrow("超出启动参数容量");
});

it("rejects an oversized combined Codex edit without persisting it under the settings lock", async () => {
	isolatedPromptHome();
	const escapedText = "\u0001".repeat(10_000);
	const outcomes = await Promise.allSettled(
		["taskGuidance", "extraAppend"].map((layer) =>
			saveSystemPromptSetting({ harness: "codex", layer, expectedValue: null, value: escapedText }),
		),
	);
	expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
	expect(outcomes.find((outcome) => outcome.status === "rejected")).toMatchObject({
		reason: expect.objectContaining({ message: expect.stringContaining("超出启动参数容量") }),
	});
	const settings = await readSystemPromptSettings("codex");
	expect(settings.revision).toBe(1);
	expect([settings.taskGuidance, settings.extraAppend]).toContain(null);
});

it("resolves Oh My Pi profiles and keeps default Kanban startup guidance beside native append", async () => {
	const home = isolatedPromptHome();
	const cwd = join(home, "task");
	const defaultAgent = join(home, ".omp", "agent");
	const namedAgent = join(home, ".omp", "profiles", "work", "agent");
	writeText(join(defaultAgent, "SYSTEM.md"), "Default profile base");
	writeText(join(namedAgent, "SYSTEM.md"), "Work profile base");
	const appendPath = join(namedAgent, "APPEND_SYSTEM.md");
	writeText(appendPath, "Work profile append");
	const environment = { HOME: home, PI_PROFILE: "work", PI_CODING_AGENT_DIR: namedAgent };
	expect(await getOmpPromptFiles([], undefined, environment)).toEqual({
		base: join(namedAgent, "SYSTEM.md"),
		append: appendPath,
	});
	expect(await getOmpPromptFiles(["-c", "--profile", "default"], undefined, environment)).toEqual({
		base: join(defaultAgent, "SYSTEM.md"),
		append: null,
	});
	await saveSystemPromptSetting({ harness: "omp", layer: "nativeBase", expectedValue: null, value: "Kanban base" });
	const plan = await prepareSessionSystemPrompt({ taskId: "task", cwd, agentId: "omp" }, { inheritsHistory: false });
	const args: string[] = [];
	expect(await applyClaudeOrOmpSystemPromptOptions("omp", args, plan, { cwd, environment })).toBe(false);
	expect(plan.snapshot?.nativeAppend).toMatchObject({ source: expect.stringContaining(appendPath) });
	expect(plan.snapshot?.base.source).toContain(join(namedAgent, "SYSTEM.md"));
	expect(plan.guidance).toContain("Kanban Task Workspace");
	expect(args).toEqual([]);
});

it("uses actual scoped OpenCode config and agent definitions and honors disabled project config", async () => {
	const home = isolatedPromptHome();
	const cwd = join(home, "project");
	const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config") };
	const input = { cwd, environment, args: ["-c", "--agent", "plan"], inline: { default_agent: "  " } };
	writeText(join(cwd, "agents", "plan.md"), "A repository document");
	expect(await readOpenCodeExplicitSystemPromptSource(input)).toEqual({ agentId: "plan", source: null });
	const globalAgent = join(environment.XDG_CONFIG_HOME, "opencode", "agents", "plan.md");
	const projectAgent = join(cwd, ".opencode", "agents", "plan.md");
	writeText(globalAgent, "Global markdown agent");
	writeText(projectAgent, "Project markdown agent");
	expect((await readOpenCodeExplicitSystemPromptSource(input)).source).toBe(projectAgent);
	expect(
		(
			await readOpenCodeExplicitSystemPromptSource({
				...input,
				environment: { ...environment, OPENCODE_DISABLE_PROJECT_CONFIG: "true" },
			})
		).source,
	).toBe(globalAgent);
	expect((await readOpenCodeExplicitSystemPromptSource({ ...input, cwd: undefined })).source).toBe(globalAgent);
	expect((await readOpenCodeExplicitSystemPromptSource({ ...input, args: [] })).agentId).toBe("build");
});

it("merges OpenCode hooks with empty inline config and transports large configured prompts in a file", async () => {
	const cwd = isolatedPromptHome();
	const userConfig = join(cwd, "native.jsonc");
	writeText(userConfig, '{ "plugin": ["user-plugin"] }');
	const guidance = `  ${"\\".repeat(96_000)}{env:keep-literal}\n`;
	await saveSystemPromptSetting({ harness: "opencode", layer: "nativeBase", expectedValue: null, value: guidance });
	const input = {
		binary: join(cwd, "opencode-unavailable"),
		args: [],
		cwd,
		environment: { HOME: cwd, OPENCODE_CONFIG: userConfig, OPENCODE_CONFIG_CONTENT: "" },
		plan: await prepareSessionSystemPrompt({ taskId: "task", agentId: "opencode", cwd }, { inheritsHistory: false }),
		hookPlugin: "file:///kanban-hook",
	};
	const overlay = await resolveOpenCodeSystemPromptOverlay(input);
	const serialized = JSON.parse(overlay ?? "{}");
	expect(serialized.plugin).toEqual([input.hookPlugin]);
	const system = serialized.agent?.build?.prompt;
	const [, file] = system.match(/^\s*\{file:([^}]+)\}\n$/);
	expect(readFileSync(file, "utf8")).toBe(guidance.trim());
	expect(input.plan.snapshot?.base.text).toBe(guidance);
	await expect(
		resolveOpenCodeSystemPromptOverlay({
			...input,
			environment: { ...input.environment, OPENCODE_CONFIG_CONTENT: "{invalid" },
		}),
	).rejects.toThrow("OPENCODE_CONFIG_CONTENT");
});
