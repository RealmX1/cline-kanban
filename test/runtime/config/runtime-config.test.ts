import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY,
	loadGlobalRuntimeConfig,
	loadRuntimeConfig,
	pickBestInstalledAgentIdFromDetected,
	readAgentWorkspaceTrustPolicy,
	readAntigravityAutoCompactOverrideSetting,
	readClaudeAutoCompactWindowSetting,
	readCodexContextWindowAutoCompactSetting,
	readIdleContextCompactionConfig,
	saveRuntimeConfig,
	updateGlobalRuntimeConfig,
	updateRuntimeConfig,
} from "../../../src/config/runtime-config";
import {
	DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
	DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
	formatTokenCountCompact,
	parsePositiveTokenCountInput,
	runtimeConfigSaveRequestSchema,
} from "../../../src/core/api-contract";
import { createTempDir } from "../../utilities/temp-dir";

function withTemporaryEnv<T>(
	input: {
		home: string;
		pathPrefix?: string;
		replacePath?: boolean;
	},
	run: () => Promise<T>,
): Promise<T> {
	const previousHome = process.env.HOME;
	const previousUserProfile = process.env.USERPROFILE;
	const previousPath = process.env.PATH;
	process.env.HOME = input.home;
	process.env.USERPROFILE = input.home;
	if (input.pathPrefix) {
		process.env.PATH = input.replacePath
			? input.pathPrefix
			: previousPath
				? `${input.pathPrefix}${delimiter}${previousPath}`
				: input.pathPrefix;
	}
	return run().finally(() => {
		if (previousHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = previousHome;
		}
		if (previousUserProfile === undefined) {
			delete process.env.USERPROFILE;
		} else {
			process.env.USERPROFILE = previousUserProfile;
		}
		if (input.pathPrefix) {
			if (previousPath === undefined) {
				delete process.env.PATH;
			} else {
				process.env.PATH = previousPath;
			}
		}
	});
}

function writeFakeCommand(binDir: string, command: string): void {
	mkdirSync(binDir, { recursive: true });
	if (process.platform === "win32") {
		const scriptPath = join(binDir, `${command}.cmd`);
		writeFileSync(scriptPath, "@echo off\r\nexit /b 0\r\n", "utf8");
		return;
	}
	const scriptPath = join(binDir, command);
	writeFileSync(scriptPath, "#!/bin/sh\nexit 0\n", "utf8");
	chmodSync(scriptPath, 0o755);
}

describe.sequential("runtime-config auto agent selection", () => {
	it("OMP 新任务默认使用 ACP，保存过的终端偏好优先", async () => {
		const home = createTempDir("kanban-omp-default-");
		try {
			await withTemporaryEnv({ home: home.path }, async () => {
				const initial = await loadGlobalRuntimeConfig();
				expect(initial.ompAgentSessionTransportForNewTasks).toBe("acp_stdio_subprocess");
				await updateGlobalRuntimeConfig(initial, { ompAgentSessionTransportForNewTasks: "pty_terminal" });
				expect((await loadGlobalRuntimeConfig()).ompAgentSessionTransportForNewTasks).toBe("pty_terminal");
			});
		} finally {
			home.cleanup();
		}
	});

	it.each([
		["cline", "kimi", "kimi"],
		["cline", "omp", "omp"],
		["cline", "", "codex"],
		["codex", "claude", "codex"],
	] as const)(
		"旧默认 %s 在已安装 %s 时解析为 %s，保留原始配置",
		async (storedAgentId, installedCommand, expectedAgentId) => {
			const isolatedHome = createTempDir("kanban-retired-cline-default-home-");
			const isolatedBinaryDirectory = createTempDir("kanban-retired-cline-default-binaries-");
			try {
				if (installedCommand) writeFakeCommand(isolatedBinaryDirectory.path, installedCommand);
				const configDirectory = join(isolatedHome.path, ".cline", "kanban");
				mkdirSync(configDirectory, { recursive: true });
				const configPath = join(configDirectory, "config.json");
				const originalConfig = JSON.stringify({ selectedAgentId: storedAgentId });
				writeFileSync(configPath, originalConfig);
				await withTemporaryEnv(
					{ home: isolatedHome.path, pathPrefix: isolatedBinaryDirectory.path, replacePath: true },
					async () => {
						expect((await loadGlobalRuntimeConfig()).selectedAgentId).toBe(expectedAgentId);
						expect(readFileSync(configPath, "utf8")).toBe(originalConfig);
					},
				);
			} finally {
				isolatedHome.cleanup();
				isolatedBinaryDirectory.cleanup();
			}
		},
	);
	it("热接管选择跨全局、项目和并发设置更新保留，全量保存省略字段也不清除它", async () => {
		const isolatedHome = createTempDir("kanban-pty-host-preference-home-");
		const isolatedProject = createTempDir("kanban-pty-host-preference-project-");
		try {
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const originalConfig = await loadGlobalRuntimeConfig();
				expect(originalConfig.agentSessionPtyHostEnablementPreference).toBeUndefined();
				await updateGlobalRuntimeConfig(originalConfig, { agentSessionPtyHostEnablementPreference: "disabled" });
				await Promise.all([
					updateGlobalRuntimeConfig(originalConfig, { notificationSoundEnabled: false }),
					updateRuntimeConfig(isolatedProject.path, { commitPromptTemplate: "保留并发修改" }),
				]);
				const current = await loadRuntimeConfig(isolatedProject.path);
				expect(current.agentSessionPtyHostEnablementPreference).toBe("disabled");
				const { agentSessionPtyHostEnablementPreference: _preference, ...otherSettings } = current;
				await saveRuntimeConfig(isolatedProject.path, otherSettings);
				const reloaded = await loadGlobalRuntimeConfig();
				expect(reloaded.agentSessionPtyHostEnablementPreference).toBe("disabled");
				expect(reloaded.notificationSoundEnabled).toBe(false);
				expect(reloaded.commitPromptTemplate).toBe("保留并发修改");
				await updateRuntimeConfig(isolatedProject.path, { agentSessionPtyHostEnablementPreference: "enabled" });
				expect((await loadGlobalRuntimeConfig()).agentSessionPtyHostEnablementPreference).toBe("enabled");
			});
		} finally {
			isolatedProject.cleanup();
			isolatedHome.cleanup();
		}
	});

	it("配置读取失败不得当成字段缺失或在保存其他设置时覆盖原文件", async () => {
		const isolatedHome = createTempDir("kanban-pty-host-corrupt-config-");
		try {
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const configPath = join(isolatedHome.path, ".cline", "kanban", "config.json");
				const originalConfig = await loadGlobalRuntimeConfig();
				mkdirSync(join(configPath, ".."), { recursive: true });
				for (const originalContents of [
					"{broken",
					"null",
					'{"agentSessionPtyHostEnablementPreference":"invalid"}',
				]) {
					writeFileSync(configPath, originalContents);
					await expect(loadGlobalRuntimeConfig()).rejects.toThrow(configPath);
					await expect(
						updateGlobalRuntimeConfig(originalConfig, { notificationSoundEnabled: false }),
					).rejects.toThrow(configPath);
					expect(readFileSync(configPath, "utf8")).toBe(originalContents);
				}
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it("selects agents using the configured priority order", () => {
		expect(pickBestInstalledAgentIdFromDetected(["codex", "opencode", "gemini"])).toBe("codex");
		expect(pickBestInstalledAgentIdFromDetected(["opencode", "droid", "gemini"])).toBe("droid");
		expect(pickBestInstalledAgentIdFromDetected(["cursor-agent", "droid", "gemini"])).toBe("cursor");
		expect(pickBestInstalledAgentIdFromDetected(["kiro-cli", "gemini"])).toBe("kiro");
		expect(pickBestInstalledAgentIdFromDetected(["droid", "gemini", "cline"])).toBe("droid");
		expect(pickBestInstalledAgentIdFromDetected(["gemini", "cline"])).toBeNull();
		expect(pickBestInstalledAgentIdFromDetected(["claude", "codex", "cline"])).toBe("claude");
		expect(pickBestInstalledAgentIdFromDetected(["claude", "droid"])).toBe("claude");
		expect(pickBestInstalledAgentIdFromDetected(["cline"])).toBeNull();
		expect(pickBestInstalledAgentIdFromDetected([])).toBeNull();
	});

	it("auto-selects and persists when unset", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-");

		try {
			writeFakeCommand(tempBin, "opencode");
			writeFakeCommand(tempBin, "codex");
			writeFakeCommand(tempBin, "gemini");

			const previousShell = process.env.SHELL;
			try {
				process.env.SHELL = "/definitely-not-a-shell";
				const isolatedPath = `${tempBin}${delimiter}/usr/bin${delimiter}/bin`;
				await withTemporaryEnv({ home: tempHome, pathPrefix: isolatedPath, replacePath: true }, async () => {
					const state = await loadRuntimeConfig(tempProject);
					expect(state.selectedAgentId).toBe("codex");
					const persisted = JSON.parse(
						readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
					) as {
						selectedAgentId?: string;
						agentAutonomousModeEnabled?: boolean;
						newTaskStartInPlanModeByDefault?: boolean;
						readyForReviewNotificationsEnabled?: boolean;
						commitPromptTemplate?: string;
						openPrPromptTemplate?: string;
					};
					expect(persisted.selectedAgentId).toBe("codex");
					expect(persisted.agentAutonomousModeEnabled).toBeUndefined();
					expect(persisted.newTaskStartInPlanModeByDefault).toBeUndefined();
					expect(persisted.readyForReviewNotificationsEnabled).toBeUndefined();
					expect(persisted.commitPromptTemplate).toBeUndefined();
					expect(persisted.openPrPromptTemplate).toBeUndefined();

					const reloadedState = await loadRuntimeConfig(tempProject);
					expect(reloadedState.selectedAgentId).toBe("codex");
					expect(reloadedState.newTaskStartInPlanModeByDefault).toBe(true);
				});
			} finally {
				if (previousShell === undefined) {
					delete process.env.SHELL;
				} else {
					process.env.SHELL = previousShell;
				}
			}
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("does not write config when no supported CLI is detected", async () => {
		if (process.platform === "win32") {
			return;
		}
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-default-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-default-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-default-");

		try {
			const previousShell = process.env.SHELL;
			try {
				process.env.SHELL = "/definitely-not-a-shell";
				await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
					const state = await loadRuntimeConfig(tempProject);
					expect(state.selectedAgentId).toBe("codex");
					expect(existsSync(join(tempHome, ".cline", "kanban", "config.json"))).toBe(false);
				});
			} finally {
				if (previousShell === undefined) {
					delete process.env.SHELL;
				} else {
					process.env.SHELL = previousShell;
				}
			}
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("treats the home directory as global-only config scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-home-scope-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadRuntimeConfig(tempHome);
				expect(state.globalConfigPath).toBe(join(tempHome, ".cline", "kanban", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);

				const updated = await updateRuntimeConfig(tempHome, {
					selectedAgentId: "codex",
				});
				expect(updated.selectedAgentId).toBe("codex");
				expect(updated.projectConfigPath).toBeNull();

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					shortcuts?: unknown;
				};
				expect(globalPayload.selectedAgentId).toBe("codex");
				expect(globalPayload.shortcuts).toBeUndefined();
			});
		} finally {
			cleanupHome();
		}
	});

	it("loads global runtime config without a project scope", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-global-only-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const state = await loadGlobalRuntimeConfig();
				expect(state.globalConfigPath).toBe(join(tempHome, ".cline", "kanban", "config.json"));
				expect(state.projectConfigPath).toBeNull();
				expect(state.shortcuts).toEqual([]);
			});
		} finally {
			cleanupHome();
		}
	});

	it("normalizes unsupported configured agents to the default launch agent", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-set-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-set-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-set-");

		try {
			writeFakeCommand(tempBin, "claude");
			writeFakeCommand(tempBin, "codex");

			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify(
					{
						selectedAgentId: "gemini",
					},
					null,
					2,
				),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin }, async () => {
				const state = await loadRuntimeConfig(tempProject);
				expect(state.selectedAgentId).toBe("claude");
			});
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("does not auto-select when global config file already exists without selected agent", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-existing-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-existing-");
		const { path: tempBin, cleanup: cleanupBin } = createTempDir("kanban-bin-runtime-config-existing-");

		try {
			writeFakeCommand(tempBin, "codex");

			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(
				join(runtimeConfigDir, "config.json"),
				JSON.stringify(
					{
						readyForReviewNotificationsEnabled: true,
					},
					null,
					2,
				),
				"utf8",
			);

			await withTemporaryEnv({ home: tempHome, pathPrefix: tempBin, replacePath: true }, async () => {
				const state = await loadRuntimeConfig(tempProject);
				expect(state.selectedAgentId).toBe("codex");
			});
		} finally {
			cleanupBin();
			cleanupProject();
			cleanupHome();
		}
	});

	it("save omits default keys when they were not previously set", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-omit-defaults-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-omit-defaults-",
		);

		try {
			const runtimeConfigDir = join(tempHome, ".cline", "kanban");
			mkdirSync(runtimeConfigDir, { recursive: true });
			writeFileSync(join(runtimeConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "codex",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					ompAgentSessionTransportForNewTasks: "pty_terminal" as const,
					newTaskStartInPlanModeByDefault: true,
					readyForReviewNotificationsEnabled: true,
					notificationSoundEnabled: true,
					autoContinueOnConnectionDropEnabled: true,
					programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: true,
					postDeployVerificationForceCompleteEnabled: false,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					agentAutonomousModeEnabled?: boolean;
					newTaskStartInPlanModeByDefault?: boolean;
					readyForReviewNotificationsEnabled?: boolean;
					notificationSoundEnabled?: boolean;
					commitPromptTemplate?: string;
					openPrPromptTemplate?: string;
				};
				expect(globalPayload.selectedAgentId).toBe("codex");
				expect(globalPayload.agentAutonomousModeEnabled).toBeUndefined();
				expect(globalPayload.newTaskStartInPlanModeByDefault).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
				expect(globalPayload.notificationSoundEnabled).toBeUndefined();
				expect(globalPayload.commitPromptTemplate).toBeUndefined();
				expect(globalPayload.openPrPromptTemplate).toBeUndefined();
				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("removes an existing empty project config file when no shortcuts are saved", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-cleanup-empty-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-cleanup-empty-",
		);

		try {
			const runtimeProjectConfigDir = join(tempProject, ".cline", "kanban");
			mkdirSync(runtimeProjectConfigDir, { recursive: true });
			writeFileSync(join(runtimeProjectConfigDir, "config.json"), "{}", "utf8");

			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					ompAgentSessionTransportForNewTasks: "pty_terminal" as const,
					newTaskStartInPlanModeByDefault: true,
					readyForReviewNotificationsEnabled: true,
					notificationSoundEnabled: true,
					autoContinueOnConnectionDropEnabled: true,
					programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: true,
					postDeployVerificationForceCompleteEnabled: false,
					shortcuts: [],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});

				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("兼容无说明的快捷命令，并保存、修改和清空用途说明", async () => {
		const { path: home, cleanup: cleanupHome } = createTempDir("kanban-home-shortcut-description-");
		const { path: project, cleanup: cleanupProject } = createTempDir("kanban-project-shortcut-description-");
		const shortcut = { label: "Run", command: "npm start" };
		try {
			await withTemporaryEnv({ home }, async () => {
				await updateRuntimeConfig(project, { shortcuts: [shortcut] });
				expect((await loadRuntimeConfig(project)).shortcuts).toEqual([shortcut]);
				for (const description of [" 项目启动 ", "本地打包预览", " "]) {
					const request = runtimeConfigSaveRequestSchema.parse({ shortcuts: [{ ...shortcut, description }] });
					await updateRuntimeConfig(project, { shortcuts: request.shortcuts });
					expect((await loadRuntimeConfig(project)).shortcuts).toEqual([
						{ ...shortcut, description: description.trim() || undefined },
					]);
				}
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("removes the project config file when the last shortcut is deleted", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-remove-last-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-remove-last-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const current = await loadRuntimeConfig(tempProject);
				await saveRuntimeConfig(tempProject, {
					selectedAgentId: "cline",
					selectedShortcutLabel: null,
					agentAutonomousModeEnabled: true,
					ompAgentSessionTransportForNewTasks: "pty_terminal" as const,
					newTaskStartInPlanModeByDefault: true,
					readyForReviewNotificationsEnabled: true,
					notificationSoundEnabled: true,
					autoContinueOnConnectionDropEnabled: true,
					programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: true,
					postDeployVerificationForceCompleteEnabled: false,
					shortcuts: [{ label: "Ship", command: "npm run ship", icon: "rocket" }],
					commitPromptTemplate: current.commitPromptTemplateDefault,
					openPrPromptTemplate: current.openPrPromptTemplateDefault,
				});
				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(true);

				await updateRuntimeConfig(tempProject, {
					shortcuts: [],
				});

				expect(existsSync(join(tempProject, ".cline", "kanban", "config.json"))).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("updateRuntimeConfig supports partial updates", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-partial-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-partial-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const updated = await updateRuntimeConfig(tempProject, {
					selectedAgentId: "codex",
				});
				expect(updated.selectedAgentId).toBe("codex");

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					selectedAgentId?: string;
					selectedShortcutLabel?: string;
					agentAutonomousModeEnabled?: boolean;
					readyForReviewNotificationsEnabled?: boolean;
				};
				expect(globalPayload.selectedAgentId).toBe("codex");
				expect(globalPayload.selectedShortcutLabel).toBeUndefined();
				expect(globalPayload.agentAutonomousModeEnabled).toBeUndefined();
				expect(globalPayload.readyForReviewNotificationsEnabled).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists autonomous mode when disabled", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-autonomous-disabled-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-autonomous-disabled-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(tempProject, {
					agentAutonomousModeEnabled: false,
				});
				expect(updated.agentAutonomousModeEnabled).toBe(false);

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					agentAutonomousModeEnabled?: boolean;
				};
				expect(globalPayload.agentAutonomousModeEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.agentAutonomousModeEnabled).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("persists disabled new-task plan mode default explicitly", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir(
			"kanban-home-runtime-config-new-task-plan-disabled-",
		);
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-new-task-plan-disabled-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const updated = await updateRuntimeConfig(tempProject, {
					newTaskStartInPlanModeByDefault: false,
				});
				expect(updated.newTaskStartInPlanModeByDefault).toBe(false);

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as {
					newTaskStartInPlanModeByDefault?: boolean;
				};
				expect(globalPayload.newTaskStartInPlanModeByDefault).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.newTaskStartInPlanModeByDefault).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("preserves concurrent config updates across processes", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-concurrent-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-concurrent-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await loadRuntimeConfig(tempProject);

				const [selectedAgentState, autonomousModeState] = await Promise.all([
					updateRuntimeConfig(tempProject, {
						selectedAgentId: "codex",
					}),
					updateRuntimeConfig(tempProject, {
						agentAutonomousModeEnabled: false,
					}),
				]);

				expect(selectedAgentState.selectedAgentId).toBe("codex");
				expect(autonomousModeState.agentAutonomousModeEnabled).toBe(false);

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.selectedAgentId).toBe("codex");
				expect(reloaded.agentAutonomousModeEnabled).toBe(false);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("跨浏览器 origin 共享的界面偏好：一条都没有时整个键不落盘", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-ui-prefs-absent-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-ui-prefs-absent-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await updateRuntimeConfig(tempProject, { selectedAgentId: "codex" });

				const globalPayload = JSON.parse(
					readFileSync(join(tempHome, ".cline", "kanban", "config.json"), "utf8"),
				) as Record<string, unknown>;
				expect(globalPayload.userInterfacePreferencesSharedAcrossBrowserOrigins).toBeUndefined();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("跨浏览器 origin 共享的界面偏好：落盘、重载、且不被后续无关更新抹掉", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-ui-prefs-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir("kanban-project-runtime-config-ui-prefs-");

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				const saved = await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						newPeerSessionStartInPlanMode: true,
						workspaceOpenTargetPreferredApplicationId: "zed",
						projectNumericSlotGroupAssignmentsBySlotNumber: { "3": "alpha" },
						taskEditorSettingPresentationBySettingKey: { relations: "hidden" },
					},
				});
				expect(saved.userInterfacePreferencesSharedAcrossBrowserOrigins.newPeerSessionStartInPlanMode).toBe(true);
				// 这一组没传的字段必须仍是 null（尚未设定），而不是被填成某个默认值。
				expect(
					saved.userInterfacePreferencesSharedAcrossBrowserOrigins.taskCreateDialogPrimaryStartAction,
				).toBeNull();

				// 一次完全无关的更新不得顺手清掉这一组。
				await updateRuntimeConfig(tempProject, { selectedAgentId: "codex" });

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(reloaded.selectedAgentId).toBe("codex");
				expect(reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins).toEqual({
					taskConversationTranscriptDocumentVisibility: null,
					taskConversationTranscriptKeepSubstantiveAnalysisInLevel0: null,
					taskProjectAssignmentAutomaticAnalysisEnabled: null,
					newByTheWaySessionStartInPlanMode: null,
					newPeerSessionStartInPlanMode: true,
					taskCreateDialogPrimaryStartAction: null,
					taskCreateTerminalAgentModelSelectionsByProjectAndAgentKey: {},
					workspaceOpenTargetPreferredApplicationId: "zed",
					projectNumericSlotGroupAssignmentsBySlotNumber: { "3": "alpha" },
					taskEditorSettingPresentationBySettingKey: { relations: "hidden" },
					mostRecentlyUsedTaskCreateBaseRefByProjectId: {},
					taskPromptPseudoHtmlBlockRecentlyUsedCustomNames: [],
				});
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("每个项目上次建卡用的 base ref 落盘后能读回，且不被无关更新抹掉", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-base-ref-memory-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-base-ref-memory-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						mostRecentlyUsedTaskCreateBaseRefByProjectId: { "workspace-a": "feature/x" },
					},
				});
				await updateRuntimeConfig(tempProject, { selectedAgentId: "codex" });

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(
					reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins.mostRecentlyUsedTaskCreateBaseRefByProjectId,
				).toEqual({ "workspace-a": "feature/x" });

				// 整份替换是这条路径的语义：前端「忘掉某个项目的记忆」只能靠写回一份少了那个键的字典。
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						mostRecentlyUsedTaskCreateBaseRefByProjectId: { "workspace-b": "release/1" },
					},
				});
				expect(
					(await loadRuntimeConfig(tempProject)).userInterfacePreferencesSharedAcrossBrowserOrigins
						.mostRecentlyUsedTaskCreateBaseRefByProjectId,
				).toEqual({ "workspace-b": "release/1" });
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("项目归属自动分析默认未设置，跨项目重新加载保留开关且无关更新不覆盖", async () => {
		const { path: isolatedHomeDirectory, cleanup: cleanupHomeDirectory } = createTempDir(
			"kanban-home-project-assignment-preference-",
		);
		const { path: isolatedProjectDirectory, cleanup: cleanupProjectDirectory } = createTempDir(
			"kanban-project-assignment-preference-",
		);
		try {
			await withTemporaryEnv({ home: isolatedHomeDirectory }, async () => {
				expect(
					(await loadRuntimeConfig(isolatedProjectDirectory)).userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskProjectAssignmentAutomaticAnalysisEnabled,
				).toBeNull();
				await updateRuntimeConfig(isolatedProjectDirectory, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						taskProjectAssignmentAutomaticAnalysisEnabled: true,
					},
				});
				const otherProjectDirectory = join(isolatedProjectDirectory, "other-project");
				mkdirSync(otherProjectDirectory);
				await updateRuntimeConfig(otherProjectDirectory, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: { newPeerSessionStartInPlanMode: true },
				});
				expect(
					(await loadRuntimeConfig(otherProjectDirectory)).userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskProjectAssignmentAutomaticAnalysisEnabled,
				).toBe(true);
				await updateRuntimeConfig(otherProjectDirectory, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						taskProjectAssignmentAutomaticAnalysisEnabled: false,
					},
				});
				expect(
					(await loadGlobalRuntimeConfig()).userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskProjectAssignmentAutomaticAnalysisEnabled,
				).toBe(false);
				expect(
					JSON.parse(readFileSync(join(isolatedHomeDirectory, ".cline", "kanban", "config.json"), "utf8"))
						.userInterfacePreferencesSharedAcrossBrowserOrigins.taskProjectAssignmentAutomaticAnalysisEnabled,
				).toBe(false);
			});
		} finally {
			cleanupProjectDirectory();
			cleanupHomeDirectory();
		}
	});

	it("插入伪 HTML 块用过的自定义块名落盘后能读回，且按整份替换", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-pseudo-html-names-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-pseudo-html-names-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						taskPromptPseudoHtmlBlockRecentlyUsedCustomNames: ["expected_output", "constraints"],
					},
				});
				await updateRuntimeConfig(tempProject, { selectedAgentId: "codex" });

				const reloaded = await loadRuntimeConfig(tempProject);
				// 顺序有意义（最近使用在前），所以断言的是数组本身而不是集合。
				expect(
					reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskPromptPseudoHtmlBlockRecentlyUsedCustomNames,
				).toEqual(["expected_output", "constraints"]);

				// 与字典同一条语义：前端「忘掉某个块名」只能靠写回一份少了它的整份列表。
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						taskPromptPseudoHtmlBlockRecentlyUsedCustomNames: ["constraints"],
					},
				});
				expect(
					(await loadRuntimeConfig(tempProject)).userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskPromptPseudoHtmlBlockRecentlyUsedCustomNames,
				).toEqual(["constraints"]);
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("updateGlobalRuntimeConfig 以磁盘为准，不会拿调用方的陈旧快照 revert 掉别处的写入", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-stale-snapshot-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-stale-snapshot-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				// 调用方在这一刻抓到快照，之后就一直拿着它——正是 runtime 缓存 activeRuntimeConfig 的处境。
				const staleSnapshot = await loadRuntimeConfig(tempProject);

				// 另一条路径（项目作用域）写了全局字段，缓存不会被刷新。
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						workspaceOpenTargetPreferredApplicationId: "zed",
					},
				});

				// 拿陈旧快照做一次无关的全局更新，那次写入必须原样保留。
				const updated = await updateGlobalRuntimeConfig(staleSnapshot, { notificationSoundEnabled: false });

				expect(updated.notificationSoundEnabled).toBe(false);
				expect(
					updated.userInterfacePreferencesSharedAcrossBrowserOrigins.workspaceOpenTargetPreferredApplicationId,
				).toBe("zed");

				const reloaded = await loadGlobalRuntimeConfig();
				expect(
					reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins.workspaceOpenTargetPreferredApplicationId,
				).toBe("zed");
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("跨浏览器 origin 共享的界面偏好：两个 origin 各基于同一份空快照迁移，字典条目一条都不丢", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-ui-prefs-migrate-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-ui-prefs-migrate-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				// 两个 origin 首次几乎同时打开升级后的界面：各自读到的服务端快照都是「一条都没有」，
				// 于是各自只带上自己 localStorage 里那半份编组。请求串行到达服务端。
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage: {
						projectNumericSlotGroupAssignmentsBySlotNumber: { "1": "alpha", "2": "beta" },
						taskCreateTerminalAgentModelSelectionsByProjectAndAgentKey: { '["global","claude"]': "opus" },
					},
				});
				const afterSecondOrigin = await updateRuntimeConfig(tempProject, {
					userInterfacePreferenceDictionaryEntriesMigratedFromBrowserLocalStorage: {
						projectNumericSlotGroupAssignmentsBySlotNumber: { "4": "delta" },
						taskCreateTerminalAgentModelSelectionsByProjectAndAgentKey: { '["global","codex"]': "gpt" },
					},
				});

				expect(
					afterSecondOrigin.userInterfacePreferencesSharedAcrossBrowserOrigins
						.projectNumericSlotGroupAssignmentsBySlotNumber,
				).toEqual({ "1": "alpha", "2": "beta", "4": "delta" });
				expect(
					afterSecondOrigin.userInterfacePreferencesSharedAcrossBrowserOrigins
						.taskCreateTerminalAgentModelSelectionsByProjectAndAgentKey,
				).toEqual({ '["global","claude"]': "opus", '["global","codex"]': "gpt" });

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(
					reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins
						.projectNumericSlotGroupAssignmentsBySlotNumber,
				).toEqual({ "1": "alpha", "2": "beta", "4": "delta" });

				// 对立性质：用户主动解除某个槽位绑定走的是整份替换，删除必须真的落下去，
				// 不能因为「迁移会补键」而变得删不掉。
				const afterUserClearedOneSlot = await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						projectNumericSlotGroupAssignmentsBySlotNumber: { "1": "alpha", "4": "delta" },
					},
				});
				expect(
					afterUserClearedOneSlot.userInterfacePreferencesSharedAcrossBrowserOrigins
						.projectNumericSlotGroupAssignmentsBySlotNumber,
				).toEqual({ "1": "alpha", "4": "delta" });

				const reloadedAfterClear = await loadRuntimeConfig(tempProject);
				expect(
					reloadedAfterClear.userInterfacePreferencesSharedAcrossBrowserOrigins
						.projectNumericSlotGroupAssignmentsBySlotNumber,
				).toEqual({ "1": "alpha", "4": "delta" });
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});

	it("跨浏览器 origin 共享的界面偏好：显式 null 把字段清回「服务端无值」", async () => {
		const { path: tempHome, cleanup: cleanupHome } = createTempDir("kanban-home-runtime-config-ui-prefs-clear-");
		const { path: tempProject, cleanup: cleanupProject } = createTempDir(
			"kanban-project-runtime-config-ui-prefs-clear-",
		);

		try {
			await withTemporaryEnv({ home: tempHome }, async () => {
				await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						workspaceOpenTargetPreferredApplicationId: "zed",
					},
				});

				const cleared = await updateRuntimeConfig(tempProject, {
					userInterfacePreferencesSharedAcrossBrowserOrigins: {
						workspaceOpenTargetPreferredApplicationId: null,
					},
				});
				expect(
					cleared.userInterfacePreferencesSharedAcrossBrowserOrigins.workspaceOpenTargetPreferredApplicationId,
				).toBeNull();

				const reloaded = await loadRuntimeConfig(tempProject);
				expect(
					reloaded.userInterfacePreferencesSharedAcrossBrowserOrigins.workspaceOpenTargetPreferredApplicationId,
				).toBeNull();
			});
		} finally {
			cleanupProject();
			cleanupHome();
		}
	});
});

it("容量自动恢复默认开启，关闭及重开均独立于网络自动续跑", async () => {
	const directory = createTempDir("automatic-failure-settings-");
	try {
		await withTemporaryEnv({ home: directory.path }, async () => {
			const initial = await loadGlobalRuntimeConfig();
			expect(initial.codexModelCapacityErrorAutoContinuationEnabled).toBe(true);
			const disabled = await updateGlobalRuntimeConfig(initial, {
				codexModelCapacityErrorAutoContinuationEnabled: false,
			});
			expect(disabled.autoContinueOnConnectionDropEnabled).toBe(true);
			expect((await loadGlobalRuntimeConfig()).codexModelCapacityErrorAutoContinuationEnabled).toBe(false);
			const enabled = await updateGlobalRuntimeConfig(disabled, {
				codexModelCapacityErrorAutoContinuationEnabled: true,
				autoContinueOnConnectionDropEnabled: false,
			});
			expect(enabled.codexModelCapacityErrorAutoContinuationEnabled).toBe(true);
			expect(enabled.autoContinueOnConnectionDropEnabled).toBe(false);
		});
	} finally {
		directory.cleanup();
	}
});

describe.sequential("会话待命保留时间的全局配置", () => {
	it("旧配置缺省为60分钟，跨项目共享，省略更新与完整保存均保留已有值", async () => {
		const isolatedHome = createTempDir("kanban-idle-retention-config-home-");
		try {
			const directory = join(isolatedHome.path, ".cline", "kanban");
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "config.json"), JSON.stringify({ selectedAgentId: "codex" }));
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const first = await loadRuntimeConfig(join(isolatedHome.path, "project-alpha"));
				expect(first.agentSessionUserTurnIdleProcessRetentionDurationMinutes).toBe(60);
				await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					agentSessionUserTurnIdleProcessRetentionDurationMinutes: 125,
				});
				const second = await loadRuntimeConfig(join(isolatedHome.path, "project-beta"));
				expect(second.agentSessionUserTurnIdleProcessRetentionDurationMinutes).toBe(125);
				const updated = await updateGlobalRuntimeConfig(first, { notificationSoundEnabled: false });
				expect(updated.agentSessionUserTurnIdleProcessRetentionDurationMinutes).toBe(125);
				const { agentSessionUserTurnIdleProcessRetentionDurationMinutes: _omitted, ...legacySave } = second;
				const saved = await saveRuntimeConfig(join(isolatedHome.path, "project-beta"), legacySave);
				expect(saved.agentSessionUserTurnIdleProcessRetentionDurationMinutes).toBe(125);
				expect(JSON.parse(readFileSync(join(directory, "config.json"), "utf8"))).toHaveProperty(
					"agentSessionUserTurnIdleProcessRetentionDurationMinutes",
					125,
				);
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it.each([0, -1, 1.5, "60", null])("请求与持久配置均拒绝无效分钟数 %s", async (value) => {
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				agentSessionUserTurnIdleProcessRetentionDurationMinutes: value,
			}).success,
		).toBe(false);
		const isolatedHome = createTempDir("kanban-invalid-retention-config-home-");
		try {
			const directory = join(isolatedHome.path, ".cline", "kanban");
			mkdirSync(directory, { recursive: true });
			const configPath = join(directory, "config.json");
			const invalidConfig = JSON.stringify({ agentSessionUserTurnIdleProcessRetentionDurationMinutes: value });
			writeFileSync(configPath, invalidConfig);
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				await expect(loadGlobalRuntimeConfig()).rejects.toThrow("已保留原文件");
				expect(readFileSync(configPath, "utf8")).toBe(invalidConfig);
			});
		} finally {
			isolatedHome.cleanup();
		}
	});
});

describe.sequential("Antigravity 自动压缩阈值的全局配置", () => {
	it("缺省返回 600K 且标记未显式配置；保存时归一化并跨项目/全局更新保留；支持显式 null 禁用", async () => {
		const isolatedHome = createTempDir("kanban-agy-compact-config-home-");
		try {
			const directory = join(isolatedHome.path, ".cline", "kanban");
			mkdirSync(directory, { recursive: true });
			const configPath = join(directory, "config.json");
			writeFileSync(configPath, JSON.stringify({ selectedAgentId: "antigravity" }));
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const initial = await loadRuntimeConfig(join(isolatedHome.path, "project-alpha"));
				expect(initial.antigravityAutoCompactOverride).toBe(DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE);
				expect(initial.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(false);
				expect(await readAntigravityAutoCompactOverrideSetting()).toEqual({
					value: DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
					explicitlyConfigured: false,
				});

				// 更新无关字段时，不得把未显式配置的键误写到磁盘
				await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					notificationSoundEnabled: false,
				});
				expect(JSON.parse(readFileSync(configPath, "utf8"))).not.toHaveProperty("antigravityAutoCompactOverride");
				expect((await loadGlobalRuntimeConfig()).antigravityAutoCompactOverrideExplicitlyConfigured).toBe(false);

				// 把未显式配置的 loadRuntimeConfig() 快照原样回传 saveRuntimeConfig，也不得误固化默认 600K
				const unconfiguredSnapshot = await loadRuntimeConfig(join(isolatedHome.path, "project-alpha"));
				const savedUnconfigured = await saveRuntimeConfig(
					join(isolatedHome.path, "project-alpha"),
					unconfiguredSnapshot,
				);
				expect(savedUnconfigured.antigravityAutoCompactOverride).toBe(DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE);
				expect(savedUnconfigured.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(false);
				expect(JSON.parse(readFileSync(configPath, "utf8"))).not.toHaveProperty("antigravityAutoCompactOverride");

				// 项目级 .cline/kanban/config.json 即使含无效的全局键，也不得阻断项目配置加载或全局策略读取
				const projectAlphaConfigDir = join(isolatedHome.path, "project-alpha", ".cline", "kanban");
				mkdirSync(projectAlphaConfigDir, { recursive: true });
				writeFileSync(
					join(projectAlphaConfigDir, "config.json"),
					JSON.stringify({ antigravityAutoCompactOverride: "broken", shortcuts: [] }),
				);
				const loadedWithCorruptProjectGlobalKey = await loadRuntimeConfig(join(isolatedHome.path, "project-alpha"));
				expect(loadedWithCorruptProjectGlobalKey.antigravityAutoCompactOverride).toBe(
					DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
				);
				expect(await readAntigravityAutoCompactOverrideSetting()).toEqual({
					value: DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE,
					explicitlyConfigured: false,
				});

				// 显式写入默认值 "00600k" 应规范化为 "600K" 落盘并标记 explicitlyConfigured=true
				const pinnedDefault = await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					antigravityAutoCompactOverride: "00600k",
				});
				expect(pinnedDefault.antigravityAutoCompactOverride).toBe("600K");
				expect(pinnedDefault.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(true);
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty(
					"antigravityAutoCompactOverride",
					"600K",
				);

				// 百分比前导零同样对称规范化
				const percentUpdated = await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					antigravityAutoCompactOverride: "0080%",
				});
				expect(percentUpdated.antigravityAutoCompactOverride).toBe("80%");

				// 写入自定义简写并跨项目共享
				await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					antigravityAutoCompactOverride: " 0.5m ",
				});
				const otherProject = await loadRuntimeConfig(join(isolatedHome.path, "project-beta"));
				expect(otherProject.antigravityAutoCompactOverride).toBe("0.5M");
				expect(otherProject.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(true);

				// 显式设置为 null（回退 Antigravity 原生默认）并在后续无关保存与省略全量保存中保留
				const disabled = await updateGlobalRuntimeConfig(otherProject, {
					antigravityAutoCompactOverride: null,
				});
				expect(disabled.antigravityAutoCompactOverride).toBeNull();
				expect(disabled.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(true);
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty("antigravityAutoCompactOverride", null);
				expect(await readAntigravityAutoCompactOverrideSetting()).toEqual({
					value: null,
					explicitlyConfigured: true,
				});

				const afterUnrelated = await updateGlobalRuntimeConfig(disabled, {
					readyForReviewNotificationsEnabled: false,
				});
				expect(afterUnrelated.antigravityAutoCompactOverride).toBeNull();
				expect(afterUnrelated.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(true);

				const { antigravityAutoCompactOverride: _omitted, ...legacySave } = afterUnrelated;
				const saved = await saveRuntimeConfig(join(isolatedHome.path, "project-beta"), legacySave);
				expect(saved.antigravityAutoCompactOverride).toBeNull();
				expect(saved.antigravityAutoCompactOverrideExplicitlyConfigured).toBe(true);
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty("antigravityAutoCompactOverride", null);
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it.each(["", "   ", "0", "0K", "-500K", "120%", "0%", "4294967296", "3000M", "abc", 600000, true])(
		"请求与持久配置均拒绝无效 Antigravity 自动压缩阈值 %s",
		async (value) => {
			expect(
				runtimeConfigSaveRequestSchema.safeParse({
					antigravityAutoCompactOverride: value,
				}).success,
			).toBe(false);
			const isolatedHome = createTempDir("kanban-invalid-agy-compact-config-home-");
			try {
				const directory = join(isolatedHome.path, ".cline", "kanban");
				mkdirSync(directory, { recursive: true });
				const configPath = join(directory, "config.json");
				const invalidConfig = JSON.stringify({ antigravityAutoCompactOverride: value });
				writeFileSync(configPath, invalidConfig);
				await withTemporaryEnv({ home: isolatedHome.path }, async () => {
					await expect(loadGlobalRuntimeConfig()).rejects.toThrow("已保留原文件");
					expect(readFileSync(configPath, "utf8")).toBe(invalidConfig);
				});
			} finally {
				isolatedHome.cleanup();
			}
		},
	);
});

describe.sequential("跨 Harness 统一 Workspace Trust 策略的全局配置", () => {
	it("缺省返回 worktrees_and_registered_projects 且不污染磁盘；切换 allow_all 后跨项目与无关更新保留", async () => {
		const isolatedHome = createTempDir("kanban-workspace-trust-policy-config-home-");
		try {
			const directory = join(isolatedHome.path, ".cline", "kanban");
			mkdirSync(directory, { recursive: true });
			const configPath = join(directory, "config.json");
			writeFileSync(configPath, JSON.stringify({ selectedAgentId: "antigravity" }));
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const initial = await loadRuntimeConfig(join(isolatedHome.path, "project-alpha"));
				expect(initial.agentWorkspaceTrustPolicy).toBe(DEFAULT_RUNTIME_AGENT_WORKSPACE_TRUST_POLICY);
				expect(await readAgentWorkspaceTrustPolicy()).toBe("worktrees_and_registered_projects");

				// 更新无关字段时，不得向磁盘写入默认 agentWorkspaceTrustPolicy
				await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					notificationSoundEnabled: false,
				});
				expect(JSON.parse(readFileSync(configPath, "utf8"))).not.toHaveProperty("agentWorkspaceTrustPolicy");

				// 切换为 allow_all 后跨项目生效，且后续无关更新与省略字段的 saveRuntimeConfig 均保留 allow_all
				const allowAllState = await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					agentWorkspaceTrustPolicy: "allow_all",
				});
				expect(allowAllState.agentWorkspaceTrustPolicy).toBe("allow_all");
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty(
					"agentWorkspaceTrustPolicy",
					"allow_all",
				);
				expect(await readAgentWorkspaceTrustPolicy()).toBe("allow_all");

				const otherProject = await loadRuntimeConfig(join(isolatedHome.path, "project-beta"));
				expect(otherProject.agentWorkspaceTrustPolicy).toBe("allow_all");

				const afterUnrelated = await updateGlobalRuntimeConfig(otherProject, {
					readyForReviewNotificationsEnabled: false,
				});
				expect(afterUnrelated.agentWorkspaceTrustPolicy).toBe("allow_all");

				const { agentWorkspaceTrustPolicy: _omitted, ...legacySave } = afterUnrelated;
				const saved = await saveRuntimeConfig(join(isolatedHome.path, "project-beta"), legacySave);
				expect(saved.agentWorkspaceTrustPolicy).toBe("allow_all");
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty(
					"agentWorkspaceTrustPolicy",
					"allow_all",
				);

				// 切回默认档并落盘
				const backToDefault = await updateRuntimeConfig(join(isolatedHome.path, "project-alpha"), {
					agentWorkspaceTrustPolicy: "worktrees_and_registered_projects",
				});
				expect(backToDefault.agentWorkspaceTrustPolicy).toBe("worktrees_and_registered_projects");
				expect(JSON.parse(readFileSync(configPath, "utf8"))).toHaveProperty(
					"agentWorkspaceTrustPolicy",
					"worktrees_and_registered_projects",
				);
				expect(await readAgentWorkspaceTrustPolicy()).toBe("worktrees_and_registered_projects");
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it("请求 schema 拒绝非法策略值，磁盘未知值平滑回退默认值", async () => {
		expect(runtimeConfigSaveRequestSchema.safeParse({ agentWorkspaceTrustPolicy: "invalid_mode" }).success).toBe(
			false,
		);
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				agentWorkspaceTrustPolicy: "worktrees_and_registered_projects",
			}).success,
		).toBe(true);
		expect(runtimeConfigSaveRequestSchema.safeParse({ agentWorkspaceTrustPolicy: "allow_all" }).success).toBe(true);

		const isolatedHome = createTempDir("kanban-invalid-trust-policy-config-home-");
		try {
			const directory = join(isolatedHome.path, ".cline", "kanban");
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, "config.json"),
				JSON.stringify({ selectedAgentId: "codex", agentWorkspaceTrustPolicy: "unknown_future_policy" }),
			);
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				expect((await loadGlobalRuntimeConfig()).agentWorkspaceTrustPolicy).toBe(
					"worktrees_and_registered_projects",
				);
				expect(await readAgentWorkspaceTrustPolicy()).toBe("worktrees_and_registered_projects");
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it("空闲自动压缩配置默认 off / 250K / 6m，支持持久化并拒绝已退役 cline", async () => {
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				idleContextCompaction: {
					mode: "enabled",
					defaultMinContextTokens: 250_000,
					leadTimeBeforeExpiryMinutes: 6,
					awaitingUserReplyGuardMode: "deterministic_and_lightweight_classifier",
					harnessOverrides: { cline: { enabled: true } },
				},
			}).success,
		).toBe(false);

		const isolatedHome = createTempDir("kanban-idle-compaction-config-home-");
		try {
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const initial = await readIdleContextCompactionConfig();
				expect(initial.mode).toBe("off");
				expect(initial.defaultMinContextTokens).toBe(250_000);
				expect(initial.conservativeMinContextTokens).toBe(350_000);
				expect(initial.leadTimeBeforeExpiryMinutes).toBe(6);

				const updated = await updateRuntimeConfig(join(isolatedHome.path, "project-beta"), {
					idleContextCompaction: {
						mode: "dry_run",
						defaultMinContextTokens: 300_000,
						conservativeMinContextTokens: 390_000,
						leadTimeBeforeExpiryMinutes: 8,
						awaitingUserReplyGuardMode: "deterministic_only",
						harnessOverrides: { antigravity: { enabled: true }, codex: { enabled: false } },
					},
				});
				expect(updated.idleContextCompaction).toMatchObject({
					mode: "dry_run",
					defaultMinContextTokens: 300_000,
					conservativeMinContextTokens: 390_000,
					leadTimeBeforeExpiryMinutes: 8,
					awaitingUserReplyGuardMode: "deterministic_only",
					harnessOverrides: { antigravity: { enabled: true }, codex: { enabled: false } },
				});
				expect(await readIdleContextCompactionConfig()).toEqual(updated.idleContextCompaction);
			});
		} finally {
			isolatedHome.cleanup();
		}
	});

	it("Codex 与 Claude 上下文窗口和自动压缩配置遵守三态非钉死语义、跨字段校验与默认值", async () => {
		expect(parsePositiveTokenCountInput("872K")).toBe(872_000);
		expect(parsePositiveTokenCountInput("0.6m")).toBe(600_000);
		expect(parsePositiveTokenCountInput("600000")).toBe(600_000);
		expect(parsePositiveTokenCountInput("50K", { minTokens: 100_000 })).toBeNull();
		expect(formatTokenCountCompact(872_000)).toBe("872K");
		expect(formatTokenCountCompact(1_000_000)).toBe("1M");
		expect(formatTokenCountCompact(258_400)).toBe("258400");

		// 契约校验：Codex 压缩阈值不得大于上下文窗口；Claude 下限 100K
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				codexModelContextWindow: 500_000,
				codexAutoCompactTokenLimit: 600_000,
			}).success,
		).toBe(false);
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				codexModelContextWindow: 872_000,
				codexAutoCompactTokenLimit: 600_000,
				claudeAutoCompactWindow: 600_000,
			}).success,
		).toBe(true);
		expect(
			runtimeConfigSaveRequestSchema.safeParse({
				claudeAutoCompactWindow: 99_999,
			}).success,
		).toBe(false);

		const isolatedHome = createTempDir("kanban-unified-compact-config-home-");
		try {
			await withTemporaryEnv({ home: isolatedHome.path }, async () => {
				const projectPath = join(isolatedHome.path, "project-gamma");
				const loaded = await loadRuntimeConfig(projectPath);
				expect(loaded.codexModelContextWindow).toBe(DEFAULT_CODEX_MODEL_CONTEXT_WINDOW);
				expect(loaded.codexModelContextWindowExplicitlyConfigured).toBe(false);
				expect(loaded.codexAutoCompactTokenLimit).toBe(DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT);
				expect(loaded.codexAutoCompactTokenLimitExplicitlyConfigured).toBe(false);
				expect(loaded.claudeAutoCompactWindow).toBe(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW);
				expect(loaded.claudeAutoCompactWindowExplicitlyConfigured).toBe(false);

				// 原样回传未显式落盘的快照不得把默认键固化到 config.json
				await saveRuntimeConfig(projectPath, loaded);
				const diskAfterUnchangedSave = JSON.parse(readFileSync(loaded.globalConfigPath, "utf8")) as Record<
					string,
					unknown
				>;
				expect(Object.hasOwn(diskAfterUnchangedSave, "codexModelContextWindow")).toBe(false);
				expect(Object.hasOwn(diskAfterUnchangedSave, "codexAutoCompactTokenLimit")).toBe(false);
				expect(Object.hasOwn(diskAfterUnchangedSave, "claudeAutoCompactWindow")).toBe(false);

				// 窗口未显式落盘（走默认 872K）时，单边保存超过 872K 的压缩阈值应被服务端拒绝
				await expect(
					updateRuntimeConfig(projectPath, {
						codexAutoCompactTokenLimit: 950_000,
					}),
				).rejects.toThrow("Codex auto-compact token limit cannot exceed Codex context window.");

				// 仅缩小 Codex 窗口（不钉死压缩阈值）应允许保存，且仅写入被显式修改的键
				const narrowed = await updateRuntimeConfig(projectPath, {
					codexModelContextWindow: 500_000,
				});
				expect(narrowed.codexModelContextWindow).toBe(500_000);
				expect(narrowed.codexModelContextWindowExplicitlyConfigured).toBe(true);
				expect(narrowed.codexAutoCompactTokenLimitExplicitlyConfigured).toBe(false);

				// 已钉死窗口为 500K 后，再显式保存 600K 压缩阈值应被拒绝
				await expect(
					updateRuntimeConfig(projectPath, {
						codexAutoCompactTokenLimit: 600_000,
					}),
				).rejects.toThrow("Codex auto-compact token limit cannot exceed Codex context window.");

				// 同时更新为合法值及 Claude 700K
				const expanded = await updateGlobalRuntimeConfig(narrowed, {
					codexModelContextWindow: 872_000,
					codexAutoCompactTokenLimit: 650_000,
					claudeAutoCompactWindow: 700_000,
				});
				expect(expanded.codexModelContextWindow).toBe(872_000);
				expect(expanded.codexAutoCompactTokenLimit).toBe(650_000);
				expect(expanded.claudeAutoCompactWindow).toBe(700_000);
				expect(await readCodexContextWindowAutoCompactSetting()).toEqual({
					modelContextWindow: { value: 872_000, explicitlyConfigured: true },
					autoCompactTokenLimit: { value: 650_000, explicitlyConfigured: true },
				});
				expect(await readClaudeAutoCompactWindowSetting()).toEqual({
					value: 700_000,
					explicitlyConfigured: true,
				});

				// 显式置 null 应落盘并保留 explicitlyConfigured=true
				const cleared = await updateRuntimeConfig(projectPath, {
					codexModelContextWindow: null,
					codexAutoCompactTokenLimit: null,
					claudeAutoCompactWindow: null,
				});
				expect(cleared.codexModelContextWindow).toBeNull();
				expect(cleared.codexAutoCompactTokenLimit).toBeNull();
				expect(cleared.claudeAutoCompactWindow).toBeNull();
				expect(await readCodexContextWindowAutoCompactSetting()).toEqual({
					modelContextWindow: { value: null, explicitlyConfigured: true },
					autoCompactTokenLimit: { value: null, explicitlyConfigured: true },
				});
				expect(await readClaudeAutoCompactWindowSetting()).toEqual({
					value: null,
					explicitlyConfigured: true,
				});
			});
		} finally {
			isolatedHome.cleanup();
		}
	});
});
