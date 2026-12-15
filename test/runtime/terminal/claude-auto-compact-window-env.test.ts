import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW } from "../../../src/core/api-contract";
import { prepareAgentLaunch } from "../../../src/terminal/agent-session-adapters";
import {
	CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY,
	readAmbientClaudeAutoCompactWindowOverrideSync,
	resolveClaudeAutoCompactWindowEnv,
} from "../../../src/terminal/claude-auto-compact-window-env";
import { KanbanClaudeCodeForkedSessionWorkBranchExecutor } from "../../../src/terminal/claude-forked-work-branch-executor";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("claude-auto-compact-window-env", () => {
	it("按 env > settings.json 顶层与模型专属 modelSettings 探测宿主覆盖，并尊重单次启动 HOME", () => {
		const claudeDir = createTempDir("claude-ambient-dir-");
		writeFileSync(
			join(claudeDir, "settings.json"),
			JSON.stringify({
				modelSettings: {
					"claude-opus-5-5": {
						effortLevel: "high",
						autoCompactWindow: 400_000,
					},
				},
			}),
			"utf8",
		);
		// 全局/default 视图识别模型专属覆盖，避免静默压掉用户按模型配置
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
			}),
		).toEqual({
			value: "400000",
			source: "settings_json_model",
			modelKey: "claude-opus-5-5",
		});
		// 指定具体模型时精确匹配：命中返回该模型覆盖，未命中则返回 null（允许注入 Kanban 默认 600K）
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
				modelId: "claude-opus-5-5",
			}),
		).toEqual({
			value: "400000",
			source: "settings_json_model",
			modelKey: "claude-opus-5-5",
		});
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
				modelId: "claude-fable-5-2",
			}),
		).toBeNull();
		// 兼容 `[1m]` 窗口后缀与追踪别名（opus / opus[1m]）
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
				modelId: "claude-opus-5-5[1m]",
			}),
		).toEqual({
			value: "400000",
			source: "settings_json_model",
			modelKey: "claude-opus-5-5",
		});
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
				modelId: "opus[1m]",
			}),
		).toEqual({
			value: "400000",
			source: "settings_json_model",
			modelKey: "claude-opus-5-5",
		});
		// settings.json 明确声明顶层 model 但该默认模型无 modelSettings 时，不得误抓取无关小模型
		const explicitDefaultModelDir = createTempDir("claude-explicit-default-model-");
		writeFileSync(
			join(explicitDefaultModelDir, "settings.json"),
			JSON.stringify({
				model: "claude-opus-5-5",
				modelSettings: {
					"claude-haiku-4-5": {
						autoCompactWindow: 150_000,
					},
				},
			}),
			"utf8",
		);
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: explicitDefaultModelDir,
			}),
		).toBeNull();

		writeFileSync(
			join(claudeDir, "settings.json"),
			JSON.stringify({
				autoCompactWindow: 600_000,
				modelSettings: {
					"claude-opus-5-5": {
						effortLevel: "high",
					},
				},
			}),
			"utf8",
		);
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
			}),
		).toEqual({
			value: "600000",
			source: "settings_json",
		});

		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "750k" },
				claudeConfigDir: claudeDir,
			}),
		).toEqual({
			value: "750k",
			source: "env",
		});

		writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ autoCompactWindow: "auto" }), "utf8");
		expect(
			readAmbientClaudeAutoCompactWindowOverrideSync({
				processEnv: {},
				claudeConfigDir: claudeDir,
			}),
		).toEqual({
			value: "auto",
			source: "settings_json",
		});

		// 单次启动 requestEnv.HOME 优先于宿主 HOME
		const childHome = createTempDir("claude-child-home-");
		mkdirSync(join(childHome, ".claude"), { recursive: true });
		writeFileSync(
			join(childHome, ".claude", "settings.json"),
			JSON.stringify({ autoCompactWindow: 425_000 }),
			"utf8",
		);
		expect(
			resolveClaudeAutoCompactWindowEnv({
				requestEnv: { HOME: childHome },
				processEnv: { HOME: createTempDir("claude-empty-host-home-") },
			}),
		).toEqual({});
	});

	it("按四层优先级注入或清除 CLAUDE_CODE_AUTO_COMPACT_WINDOW（含 Windows 大小写变体清理）", () => {
		const claudeDir = createTempDir("claude-resolve-dir-");

		// 1. 全默认注入 600000
		expect(
			resolveClaudeAutoCompactWindowEnv({
				processEnv: {},
				claudeConfigDir: claudeDir,
			}),
		).toEqual({
			[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY]: String(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW),
		});

		// 2. 未显式落盘且宿主 env 或 settings.json 顶层存在时原样继承（不强压 env）
		expect(
			resolveClaudeAutoCompactWindowEnv({
				processEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" },
				claudeConfigDir: claudeDir,
			}),
		).toEqual({});
		writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ autoCompactWindow: 600_000 }), "utf8");
		expect(
			resolveClaudeAutoCompactWindowEnv({
				processEnv: {},
				claudeConfigDir: claudeDir,
			}),
		).toEqual({});

		// 3. 显式 config.json 压过宿主 env/settings；显式 null 清除继承 env（含 Windows 大小写变体）
		expect(
			resolveClaudeAutoCompactWindowEnv({
				processEnv: { claude_code_auto_compact_window: "500000" },
				platform: "win32",
				claudeConfigDir: claudeDir,
				policy: { value: 700_000, explicitlyConfigured: true },
			}),
		).toEqual({
			claude_code_auto_compact_window: undefined,
			[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY]: "700000",
		});
		expect(
			resolveClaudeAutoCompactWindowEnv({
				processEnv: { claude_code_auto_compact_window: "500000" },
				platform: "win32",
				claudeConfigDir: claudeDir,
				policy: { value: null, explicitlyConfigured: true },
			}),
		).toEqual({
			claude_code_auto_compact_window: undefined,
			[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY]: undefined,
		});

		// 4. 单次启动 requestEnv 最高优
		expect(
			resolveClaudeAutoCompactWindowEnv({
				requestEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "800000" },
				processEnv: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "500000" },
				claudeConfigDir: claudeDir,
				policy: { value: 700_000, explicitlyConfigured: true },
			}),
		).toEqual({
			[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY]: "800000",
		});
	});

	it("prepareAgentLaunch(claude) 与后台 fork 分身执行器一致尊重模型级 settings、显式数值与显式 null", async () => {
		const workDir = createTempDir("claude-adapter-work-");
		const claudeDir = createTempDir("claude-adapter-cfg-");
		writeFileSync(
			join(claudeDir, "settings.json"),
			JSON.stringify({
				modelSettings: {
					"claude-opus-5-5": {
						autoCompactWindow: 400_000,
					},
				},
			}),
			"utf8",
		);
		const prevEnv = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
		delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
		try {
			// 未指定具体模型且存在模型级 settings 时不强行注入 600000
			const launchDefaultModel = await prepareAgentLaunch({
				taskId: "task-claude-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: workDir,
				prompt: "check claude autocompact",
				env: { CLAUDE_CONFIG_DIR: claudeDir },
				claudeAutoCompactWindowPolicy: { value: 600_000, explicitlyConfigured: false },
			});
			expect(Object.hasOwn(launchDefaultModel.env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW")).toBe(false);

			// 指定其他未在 modelSettings 配置的具体模型时，仍应用 Kanban 默认 600000
			const launchOtherConcreteModel = await prepareAgentLaunch({
				taskId: "task-claude-1",
				agentId: "claude",
				binary: "claude",
				args: ["--model", "claude-fable-5-2"],
				cwd: workDir,
				prompt: "check claude autocompact",
				env: { CLAUDE_CONFIG_DIR: claudeDir },
				claudeAutoCompactWindowPolicy: { value: 600_000, explicitlyConfigured: false },
			});
			expect(launchOtherConcreteModel.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("600000");

			// Kanban 显式配置 600000 时压过 settings.json 中的模型级旧值
			const launchExplicit = await prepareAgentLaunch({
				taskId: "task-claude-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: workDir,
				prompt: "check claude autocompact",
				env: { CLAUDE_CONFIG_DIR: claudeDir },
				claudeAutoCompactWindowPolicy: { value: 600_000, explicitlyConfigured: true },
			});
			expect(launchExplicit.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("600000");

			// 显式 null 清除继承环境变量
			const launchWithExplicitNull = await prepareAgentLaunch({
				taskId: "task-claude-1",
				agentId: "claude",
				binary: "claude",
				args: [],
				cwd: workDir,
				prompt: "check claude autocompact",
				env: { CLAUDE_CONFIG_DIR: claudeDir },
				claudeAutoCompactWindowPolicy: { value: null, explicitlyConfigured: true },
			});
			expect(launchWithExplicitNull.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
			expect(Object.hasOwn(launchWithExplicitNull.env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW")).toBe(true);

			// 后台 fork 分身执行器继承显式覆盖与显式 null 清除语义
			const overrideForkExecutor = new KanbanClaudeCodeForkedSessionWorkBranchExecutor({
				claudeAutoCompactWindowPolicy: { value: 700_000, explicitlyConfigured: true },
				modelId: "default",
			});
			expect(
				overrideForkExecutor.buildChildProcessEnvironment({
					CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
					CLAUDE_CONFIG_DIR: claudeDir,
				}).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
			).toBe("700000");

			const clearForkExecutor = new KanbanClaudeCodeForkedSessionWorkBranchExecutor({
				claudeAutoCompactWindowPolicy: { value: null, explicitlyConfigured: true },
				modelId: "default",
			});
			expect(
				Object.hasOwn(
					clearForkExecutor.buildChildProcessEnvironment({
						CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000",
						CLAUDE_CONFIG_DIR: claudeDir,
					}),
					"CLAUDE_CODE_AUTO_COMPACT_WINDOW",
				),
			).toBe(false);

			// 分身执行器带 overrideModel 时，按 overrideModel 匹配 settings.json（而非忽略它沿用父 modelId）
			const overrideModelForkExecutor = new KanbanClaudeCodeForkedSessionWorkBranchExecutor({
				claudeAutoCompactWindowPolicy: { value: 600_000, explicitlyConfigured: false },
				modelId: "claude-opus-5-5",
				overrideModel: "claude-fable-5-2",
			});
			expect(
				overrideModelForkExecutor.buildChildProcessEnvironment({
					CLAUDE_CONFIG_DIR: claudeDir,
				}).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
			).toBe("600000");
		} finally {
			if (prevEnv === undefined) {
				delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
			} else {
				process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = prevEnv;
			}
		}
	});
});
