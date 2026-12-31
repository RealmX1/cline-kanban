import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as OperatingSystemModule from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET } from "../../../src/config/user-interface-preferences-shared-across-browser-origins";

const commandDiscoveryMocks = vi.hoisted(() => ({
	isBinaryAvailableOnPath: vi.fn(),
}));

const runtimeHostOperatingSystemIdentityMocks = vi.hoisted(() => ({ userInfo: vi.fn(), hostname: vi.fn() }));

vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof OperatingSystemModule>()),
	...runtimeHostOperatingSystemIdentityMocks,
}));

vi.mock("../../../src/terminal/command-discovery.js", () => ({
	isBinaryAvailableOnPath: commandDiscoveryMocks.isBinaryAvailableOnPath,
}));

import type { RuntimeConfigState } from "../../../src/config/runtime-config";
import { RUNTIME_AGENT_CATALOG } from "../../../src/core/agent-catalog";
import {
	buildRuntimeConfigResponse,
	describeUnresolvableAgentCommand,
	detectInstalledCommands,
	resolveAgentCommand,
} from "../../../src/terminal/agent-registry";

function createRuntimeConfigState(overrides: Partial<RuntimeConfigState> = {}): RuntimeConfigState {
	return {
		globalConfigPath: "/tmp/global-config.json",
		userInterfacePreferencesSharedAcrossBrowserOrigins:
			USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
		projectConfigPath: "/tmp/project-config.json",
		selectedAgentId: "claude",
		selectedShortcutLabel: null,
		agentAutonomousModeEnabled: true,
		ompAgentSessionTransportForNewTasks: "pty_terminal",
		newTaskStartInPlanModeByDefault: true,
		readyForReviewNotificationsEnabled: true,
		notificationSoundEnabled: true,
		autoContinueOnConnectionDropEnabled: true,
		programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: true,
		postDeployVerificationForceCompleteEnabled: false,
		shortcuts: [],
		commitPromptTemplate: "commit",
		openPrPromptTemplate: "pr",
		commitPromptTemplateDefault: "commit",
		openPrPromptTemplateDefault: "pr",
		...overrides,
	};
}

beforeEach(() => {
	runtimeHostOperatingSystemIdentityMocks.userInfo.mockReset().mockReturnValue({
		username: "runtime-host-account",
		uid: 1000,
		gid: 1000,
		homedir: "/home/runtime-host-account",
		shell: "/bin/sh",
	});
	runtimeHostOperatingSystemIdentityMocks.hostname.mockReset().mockReturnValue("runtime-host");
	commandDiscoveryMocks.isBinaryAvailableOnPath.mockReset();
	commandDiscoveryMocks.isBinaryAvailableOnPath.mockReturnValue(false);
	delete process.env.KANBAN_DEBUG_MODE;
	delete process.env.DEBUG_MODE;
	delete process.env.debug_mode;
});

describe("agent-registry", () => {
	it("detects installed commands from the inherited PATH", () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");

		const detected = detectInstalledCommands();

		expect(detected).toEqual(["claude"]);
		// 每个 catalog 条目的 binary 各探一次，外加 "npx"。从 catalog 推导而非硬编码，
		// 否则每加一个 agent 都要来改这个数字。
		expect(commandDiscoveryMocks.isBinaryAvailableOnPath).toHaveBeenCalledTimes(RUNTIME_AGENT_CATALOG.length + 1);
	});

	it("treats shell-only agents as unavailable", () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "npx");

		const resolved = resolveAgentCommand(createRuntimeConfigState({ selectedAgentId: "claude" }));

		expect(resolved).toBeNull();
	});

	it("discovers Google Antigravity through the native agy binary", () => {
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "agy");
		const response = buildRuntimeConfigResponse(createRuntimeConfigState({ selectedAgentId: "antigravity" }));

		expect(response.detectedCommands).toContain("agy");
		expect(response.effectiveCommand).toBe("agy");
		expect(response.agents.find((agent) => agent.id === "antigravity")).toMatchObject({
			label: "Google Antigravity",
			installed: true,
			defaultArgs: [],
		});
	});
});

describe("describeUnresolvableAgentCommand", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("点名缺的命令并提示重启看板，PATH 只进诊断且先脱敏", () => {
		const fakeToken = `sk-${"x".repeat(12)}`;
		vi.stubEnv("PATH", `/usr/bin:/opt/${fakeToken}/bin`);

		const description = describeUnresolvableAgentCommand(createRuntimeConfigState({ selectedAgentId: "codex" }));

		expect(description.userFacingMessage).toContain('("codex")');
		expect(description.userFacingMessage).toContain("restart Kanban");
		expect(description.userFacingMessage).not.toContain("/usr/bin");
		expect(description.diagnosticMessage).toContain("runtimePath=/usr/bin:");
		expect(description.diagnosticMessage).not.toContain(fakeToken);
	});

	it("已退役的 agent 说明不能再启动，不误报成缺命令", () => {
		const description = describeUnresolvableAgentCommand(createRuntimeConfigState({ selectedAgentId: "cline" }));

		expect(description.userFacingMessage).toContain('agent "cline" can no longer be launched');
	});
});

describe("buildRuntimeConfigResponse", () => {
	it("keeps curated agent default args independent of autonomous mode", () => {
		const config = createRuntimeConfigState({
			agentAutonomousModeEnabled: true,
		});

		const response = buildRuntimeConfigResponse(config);

		expect(response.agentAutonomousModeEnabled).toBe(true);
		expect(response.newTaskStartInPlanModeByDefault).toBe(true);
		expect(response.agents.map((agent) => agent.id)).toEqual([
			"claude",
			"codex",
			"cursor",
			"droid",
			"kiro",
			"kimi",
			"omp",
			"antigravity",
		]);
		expect(response.agents.find((agent) => agent.id === "claude")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "codex")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "cursor")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "droid")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "kiro")?.defaultArgs).toEqual(["chat"]);
	});

	it("omits autonomous flags from curated agent commands when disabled", () => {
		const config = createRuntimeConfigState({
			agentAutonomousModeEnabled: false,
		});
		commandDiscoveryMocks.isBinaryAvailableOnPath.mockImplementation((binary: string) => binary === "claude");

		const response = buildRuntimeConfigResponse(config);

		expect(response.agentAutonomousModeEnabled).toBe(false);
		expect(response.agents.map((agent) => agent.id)).toEqual([
			"claude",
			"codex",
			"cursor",
			"droid",
			"kiro",
			"kimi",
			"omp",
			"antigravity",
		]);
		expect(response.agents.find((agent) => agent.id === "claude")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "codex")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "cursor")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "droid")?.defaultArgs).toEqual([]);
		expect(response.agents.find((agent) => agent.id === "kiro")?.defaultArgs).toEqual(["chat"]);
		expect(response.agents.find((agent) => agent.id === "claude")?.command).toBe("claude");
		expect(response.agents.find((agent) => agent.id === "codex")?.command).toBe("codex");
		expect(response.agents.find((agent) => agent.id === "cursor")?.command).toBe("cursor-agent");
		expect(response.agents.find((agent) => agent.id === "droid")?.command).toBe("droid");
		expect(response.agents.find((agent) => agent.id === "kiro")?.command).toBe("kiro-cli chat");
	});

	it("sets debug mode from runtime environment variables", () => {
		process.env.KANBAN_DEBUG_MODE = "true";
		const response = buildRuntimeConfigResponse(createRuntimeConfigState());
		expect(response.debugModeEnabled).toBe(true);
	});

	it("supports debug_mode fallback env name", () => {
		process.env.debug_mode = "1";
		const response = buildRuntimeConfigResponse(createRuntimeConfigState());
		expect(response.debugModeEnabled).toBe(true);
	});

	it.each([false, true])("宿主账号查询不可用为 %s 时仍广播账号和主机名", (accountLookupUnavailable) => {
		if (accountLookupUnavailable)
			runtimeHostOperatingSystemIdentityMocks.userInfo.mockImplementation(() => {
				throw new Error("系统账号查询不可用");
			});
		const response = buildRuntimeConfigResponse(createRuntimeConfigState());
		expect(response.runtimeHostRemoteEditorAccessIdentity).toEqual({
			operatingSystemAccountUsername: accountLookupUnavailable ? null : "runtime-host-account",
			operatingSystemHostname: "runtime-host",
		});
	});

	it("未显式落盘时如实透传宿主 AGY_CLI_AUTO_COMPACT_OVERRIDE，已显式落盘后返回 null", () => {
		const prev = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
		process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "700K";
		try {
			const unconfigured = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					antigravityAutoCompactOverride: "600K",
					antigravityAutoCompactOverrideExplicitlyConfigured: false,
				}),
			);
			expect(unconfigured.antigravityAutoCompactOverride).toBe("600K");
			expect(unconfigured.antigravityAutoCompactOverrideAmbientEnvValue).toBe("700K");

			const configured = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					antigravityAutoCompactOverride: "600K",
					antigravityAutoCompactOverrideExplicitlyConfigured: true,
				}),
			);
			expect(configured.antigravityAutoCompactOverrideAmbientEnvValue).toBeNull();
			expect(configured.agentWorkspaceTrustPolicy).toBe("worktrees_and_registered_projects");

			const allowAll = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					agentWorkspaceTrustPolicy: "allow_all",
				}),
			);
			expect(allowAll.agentWorkspaceTrustPolicy).toBe("allow_all");
		} finally {
			if (prev === undefined) delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
			else process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prev;
		}
	});

	it("未显式落盘时如实透传宿主 Codex config.toml 与 Claude settings.json/env，已显式落盘后返回 null", () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "agent-registry-ambient-compact-"));
		const prevCodexHome = process.env.CODEX_HOME;
		const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		const prevClaudeEnv = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
		try {
			writeFileSync(
				join(tempRoot, "config.toml"),
				"model_context_window = 500000\nmodel_auto_compact_token_limit = 450000\n",
				"utf8",
			);
			process.env.CODEX_HOME = tempRoot;
			process.env.CLAUDE_CONFIG_DIR = tempRoot;
			delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;

			// 仅存在模型级 Claude 覆写时，报告 settings_json_model 及对应 modelKey
			writeFileSync(
				join(tempRoot, "settings.json"),
				JSON.stringify({ modelSettings: { "claude-opus-5-5": { autoCompactWindow: 400_000 } } }),
				"utf8",
			);
			const unconfigured = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					codexModelContextWindow: 872_000,
					codexModelContextWindowExplicitlyConfigured: false,
					codexAutoCompactTokenLimit: 600_000,
					codexAutoCompactTokenLimitExplicitlyConfigured: false,
					claudeAutoCompactWindow: 600_000,
					claudeAutoCompactWindowExplicitlyConfigured: false,
				}),
			);
			expect(unconfigured.codexModelContextWindow).toBe(872_000);
			expect(unconfigured.codexModelContextWindowExplicitlyConfigured).toBe(false);
			expect(unconfigured.codexModelContextWindowAmbientConfigValue).toBe(500_000);
			expect(unconfigured.codexAutoCompactTokenLimit).toBe(600_000);
			expect(unconfigured.codexAutoCompactTokenLimitExplicitlyConfigured).toBe(false);
			expect(unconfigured.codexAutoCompactTokenLimitAmbientConfigValue).toBe(450_000);
			expect(unconfigured.claudeAutoCompactWindow).toBe(600_000);
			expect(unconfigured.claudeAutoCompactWindowExplicitlyConfigured).toBe(false);
			expect(unconfigured.claudeAutoCompactWindowAmbientOverride).toEqual({
				value: "400000",
				source: "settings_json_model",
				modelKey: "claude-opus-5-5",
			});

			// 写入顶层 settings.json 后识别为 settings_json；再设 env 后 env 优胜
			writeFileSync(join(tempRoot, "settings.json"), JSON.stringify({ autoCompactWindow: 600_000 }), "utf8");
			const fromSettings = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					claudeAutoCompactWindowExplicitlyConfigured: false,
				}),
			);
			expect(fromSettings.claudeAutoCompactWindowAmbientOverride).toEqual({
				value: "600000",
				source: "settings_json",
			});

			process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "750k";
			const fromEnv = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					claudeAutoCompactWindowExplicitlyConfigured: false,
				}),
			);
			expect(fromEnv.claudeAutoCompactWindowAmbientOverride).toEqual({
				value: "750k",
				source: "env",
			});

			// 显式落盘非空数值后不再暴露 ambient 值
			const configured = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					codexModelContextWindow: 872_000,
					codexModelContextWindowExplicitlyConfigured: true,
					codexAutoCompactTokenLimit: 600_000,
					codexAutoCompactTokenLimitExplicitlyConfigured: true,
					claudeAutoCompactWindow: 600_000,
					claudeAutoCompactWindowExplicitlyConfigured: true,
				}),
			);
			expect(configured.codexModelContextWindowExplicitlyConfigured).toBe(true);
			expect(configured.codexAutoCompactTokenLimitExplicitlyConfigured).toBe(true);
			expect(configured.claudeAutoCompactWindowExplicitlyConfigured).toBe(true);
			expect(configured.codexModelContextWindowAmbientConfigValue).toBeNull();
			expect(configured.codexAutoCompactTokenLimitAmbientConfigValue).toBeNull();
			expect(configured.claudeAutoCompactWindowAmbientOverride).toBeNull();

			// 显式置 null（交回宿主配置）时，仍如实展示生效中的 config.toml 与 settings.json（不展示被清除的 env）
			const deferred = buildRuntimeConfigResponse(
				createRuntimeConfigState({
					codexModelContextWindow: null,
					codexModelContextWindowExplicitlyConfigured: true,
					codexAutoCompactTokenLimit: null,
					codexAutoCompactTokenLimitExplicitlyConfigured: true,
					claudeAutoCompactWindow: null,
					claudeAutoCompactWindowExplicitlyConfigured: true,
				}),
			);
			expect(deferred.codexModelContextWindowAmbientConfigValue).toBe(500_000);
			expect(deferred.codexAutoCompactTokenLimitAmbientConfigValue).toBe(450_000);
			expect(deferred.claudeAutoCompactWindowAmbientOverride).toEqual({
				value: "600000",
				source: "settings_json",
			});
		} finally {
			if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = prevCodexHome;
			if (prevClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
			if (prevClaudeEnv === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
			else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prevClaudeEnv;
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});
});
