import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareCodexRemoteConversationLaunchPlan } from "../../../src/codex-native-session-control-host/codex-remote-conversation-launch-plan";
import { inspectCodexNativeSessionControlHostArguments } from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import {
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
} from "../../../src/core/api-contract";
import { prepareAgentLaunch } from "../../../src/terminal/agent-session-adapters";
import {
	CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY,
	CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY,
	readAmbientCodexContextWindowAutoCompactConfigSync,
	resolveCodexContextWindowAutoCompactCliArguments,
} from "../../../src/terminal/codex-context-window-auto-compact-config";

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

describe("codex-context-window-auto-compact-config", () => {
	it("只读解析宿主 config.toml 与 profile 覆写，并对缺失/损坏文件安全回退 null", () => {
		const missingHome = join(createTempDir("codex-ambient-missing-"), "missing");
		expect(readAmbientCodexContextWindowAutoCompactConfigSync({ codexHome: missingHome })).toEqual({
			modelContextWindow: null,
			autoCompactTokenLimit: null,
		});

		const codexHome = createTempDir("codex-ambient-home-");
		writeFileSync(
			join(codexHome, "config.toml"),
			[
				'model = "gpt-6.3-astra"',
				"model_context_window = 872000",
				"model_auto_compact_token_limit = 600000",
				"",
				"[profiles.compact500]",
				"model_context_window = 500000",
				"model_auto_compact_token_limit = 450000",
			].join("\n"),
			"utf8",
		);
		expect(readAmbientCodexContextWindowAutoCompactConfigSync({ codexHome })).toEqual({
			modelContextWindow: 872_000,
			autoCompactTokenLimit: 600_000,
		});
		expect(readAmbientCodexContextWindowAutoCompactConfigSync({ codexHome, profileName: "compact500" })).toEqual({
			modelContextWindow: 500_000,
			autoCompactTokenLimit: 450_000,
		});

		writeFileSync(
			join(codexHome, "compact500.config.toml"),
			"model_context_window = 700000\nmodel_auto_compact_token_limit = 550000\n",
			"utf8",
		);
		expect(readAmbientCodexContextWindowAutoCompactConfigSync({ codexHome, profileName: "compact500" })).toEqual({
			modelContextWindow: 700_000,
			autoCompactTokenLimit: 550_000,
		});

		// 顶层默认 `profile = "work"`（省略 -p 时）同样应被识别，且尊重环境变量 HOME
		const defaultProfileHome = createTempDir("codex-ambient-default-profile-");
		mkdirSync(join(defaultProfileHome, ".codex"), { recursive: true });
		writeFileSync(
			join(defaultProfileHome, ".codex", "config.toml"),
			[
				'profile = "work"',
				"",
				"[profiles.work]",
				"model_context_window = 320000",
				"model_auto_compact_token_limit = 200000",
			].join("\n"),
			"utf8",
		);
		expect(
			readAmbientCodexContextWindowAutoCompactConfigSync({
				processEnv: { HOME: defaultProfileHome },
			}),
		).toEqual({
			modelContextWindow: 320_000,
			autoCompactTokenLimit: 200_000,
		});
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				processEnv: { HOME: defaultProfileHome },
			}),
		).toEqual([]);

		// 未知选项之后的 `--profile` 不得被猜测解析，须保留默认注入边界
		const unknownFlagHome = createTempDir("codex-ambient-unknown-flag-");
		writeFileSync(
			join(unknownFlagHome, "config.toml"),
			["[profiles.dev-1]", "model_context_window = 320000", "model_auto_compact_token_limit = 200000"].join("\n"),
			"utf8",
		);
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: ["--future-option", "--profile", "dev-1"],
				codexHome: unknownFlagHome,
			}),
		).toEqual([
			"-c",
			`${CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY}=${DEFAULT_CODEX_MODEL_CONTEXT_WINDOW}`,
			"-c",
			`${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=${DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT}`,
		]);

		// 前段含 `--` 或未知选项时，独立传入的 additionalRestartArgs 中的 `-p` 与 `-c` 仍能被正确识别
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: ["--future-option", "arg"],
				additionalRestartArgs: ["-p", "dev-1"],
				codexHome: unknownFlagHome,
			}),
		).toEqual([]);
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: ["--", "positional"],
				additionalRestartArgs: ["-c", "model_context_window=300000"],
				codexHome: unknownFlagHome,
			}),
		).toEqual([]);

		const corruptHome = createTempDir("codex-ambient-corrupt-");
		writeFileSync(join(corruptHome, "config.toml"), "model_context_window = [broken\n", "utf8");
		expect(readAmbientCodexContextWindowAutoCompactConfigSync({ codexHome: corruptHome })).toEqual({
			modelContextWindow: null,
			autoCompactTokenLimit: null,
		});
	});

	it("按四层优先级解析 -c 参数，并在有效窗口小于默认压缩阈值或显式置空窗口时避免越界注入", () => {
		const emptyAmbient = { modelContextWindow: null, autoCompactTokenLimit: null };

		// 1. 全默认：同时注入 872000 窗口与 600000 压缩阈值
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: emptyAmbient,
			}),
		).toEqual([
			"-c",
			`${CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY}=${DEFAULT_CODEX_MODEL_CONTEXT_WINDOW}`,
			"-c",
			`${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=${DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT}`,
		]);

		// 2. 宿主 config.toml 已有双键且 Kanban 未显式落盘：原样继承不注入 -c
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: { modelContextWindow: 872_000, autoCompactTokenLimit: 600_000 },
			}),
		).toEqual([]);

		// 3. 宿主 config.toml 仅设较小窗口 500K：不强行注入 600K 默认压缩阈值
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: { modelContextWindow: 500_000, autoCompactTokenLimit: null },
			}),
		).toEqual([]);

		// 4. 宿主 config.toml 仅设 872K 窗口：省略窗口 -c，补齐默认 600K 压缩阈值
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: { modelContextWindow: 872_000, autoCompactTokenLimit: null },
			}),
		).toEqual(["-c", `${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=600000`]);

		// 5. Kanban 显式配置压过宿主 config.toml
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: { modelContextWindow: 500_000, autoCompactTokenLimit: 450_000 },
				policy: {
					modelContextWindow: { value: 872_000, explicitlyConfigured: true },
					autoCompactTokenLimit: { value: 700_000, explicitlyConfigured: true },
				},
			}),
		).toEqual([
			"-c",
			`${CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY}=872000`,
			"-c",
			`${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=700000`,
		]);

		// 6. Kanban 显式将窗口置 null（空 config.toml）时，不向未知模型默认窗口强行注入未配置的 600K 压缩阈值
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: [],
				ambientConfig: emptyAmbient,
				policy: {
					modelContextWindow: { value: null, explicitlyConfigured: true },
					autoCompactTokenLimit: { value: DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT, explicitlyConfigured: false },
				},
			}),
		).toEqual([]);

		// 7. 单次启动参数自带 -c 覆盖最高优，且较小窗口同样抑制未配置默认压缩阈值
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: ["-c", "model_context_window=400000"],
				ambientConfig: emptyAmbient,
			}),
		).toEqual([]);
		expect(
			resolveCodexContextWindowAutoCompactCliArguments({
				existingArgs: ["--config=model_context_window=872000", "-c", "model_auto_compact_token_limit=750000"],
				ambientConfig: emptyAmbient,
				policy: {
					modelContextWindow: { value: 500_000, explicitlyConfigured: true },
					autoCompactTokenLimit: { value: 450_000, explicitlyConfigured: true },
				},
			}),
		).toEqual([]);
	});

	it("prepareAgentLaunch(codex) 注入双键并完整透传至 app-server 与 resume/fork 控制平面", async () => {
		const workDir = createTempDir("codex-adapter-work-");
		const codexHome = createTempDir("codex-adapter-home-");
		mkdirSync(codexHome, { recursive: true });
		writeFileSync(join(codexHome, "config.toml"), 'model = "gpt-6.3-astra"\n', "utf8");

		const launch = await prepareAgentLaunch({
			taskId: "task-codex-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: workDir,
			prompt: "inspect context window config",
			env: { CODEX_HOME: codexHome },
			codexContextWindowAutoCompactPolicy: {
				modelContextWindow: { value: 872_000, explicitlyConfigured: false },
				autoCompactTokenLimit: { value: 600_000, explicitlyConfigured: false },
			},
		});
		expect(launch.args).toContain("model_context_window=872000");
		expect(launch.args).toContain("model_auto_compact_token_limit=600000");

		const hostInspection = inspectCodexNativeSessionControlHostArguments(launch.args);
		expect(hostInspection.appServerRootArguments).toContain("model_context_window=872000");
		expect(hostInspection.appServerRootArguments).toContain("model_auto_compact_token_limit=600000");

		const resumeLaunch = await prepareAgentLaunch({
			taskId: "task-codex-1",
			agentId: "codex",
			binary: "codex",
			args: [],
			cwd: workDir,
			prompt: "",
			env: { CODEX_HOME: codexHome },
			observedAgentNativeConversationSessionResumeAddressing: {
				sourceAgentId: "codex",
				sourceSessionId: "0194f000-0000-7000-8000-000000000001",
				sourceSessionReuseMode: "resume_existing_session",
			},
			codexContextWindowAutoCompactPolicy: {
				modelContextWindow: { value: 872_000, explicitlyConfigured: true },
				autoCompactTokenLimit: { value: 650_000, explicitlyConfigured: true },
			},
		});
		const resumePlan = prepareCodexRemoteConversationLaunchPlan(resumeLaunch.args, workDir);
		expect(resumePlan).not.toBeNull();
		if (!resumePlan) {
			throw new Error("Expected Codex remote resume launch plan");
		}
		expect(resumePlan.appServerRootArguments).toContain("model_context_window=872000");
		expect(resumePlan.appServerRootArguments).toContain("model_auto_compact_token_limit=650000");
		expect(resumePlan.nativeThreadRequestOverrides.config).toMatchObject({
			model_context_window: 872_000,
			model_auto_compact_token_limit: 650_000,
		});

		// 基础参数含 `--` 时，注入的 `-c` 必须前置到 `--` 之前而非落成位置参数
		const terminatorLaunch = await prepareAgentLaunch({
			taskId: "task-codex-terminator",
			agentId: "codex",
			binary: "codex",
			args: ["--", "literal-positional"],
			cwd: workDir,
			prompt: "",
			env: { CODEX_HOME: codexHome },
			codexContextWindowAutoCompactPolicy: {
				modelContextWindow: { value: 872_000, explicitlyConfigured: true },
				autoCompactTokenLimit: { value: 600_000, explicitlyConfigured: true },
			},
		});
		const terminatorIndex = terminatorLaunch.args.indexOf("--");
		expect(terminatorIndex).toBeGreaterThan(0);
		expect(terminatorLaunch.args.indexOf("model_context_window=872000")).toBeGreaterThan(-1);
		expect(terminatorLaunch.args.indexOf("model_context_window=872000")).toBeLessThan(terminatorIndex);
		expect(terminatorLaunch.args.indexOf("model_auto_compact_token_limit=600000")).toBeLessThan(terminatorIndex);
	});
});
