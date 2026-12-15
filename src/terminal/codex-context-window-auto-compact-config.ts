import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import {
	DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT,
	DEFAULT_CODEX_MODEL_CONTEXT_WINDOW,
	runtimeCodexAutoCompactTokenLimitSchema,
	runtimeCodexModelContextWindowSchema,
} from "../core/api-contract";

export const CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY = "model_context_window";
export const CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY = "model_auto_compact_token_limit";

export interface CodexContextWindowAutoCompactPolicy {
	modelContextWindow: {
		value: number | null;
		explicitlyConfigured: boolean;
	};
	autoCompactTokenLimit: {
		value: number | null;
		explicitlyConfigured: boolean;
	};
}

export interface AmbientCodexContextWindowAutoCompactConfig {
	modelContextWindow: number | null;
	autoCompactTokenLimit: number | null;
}

type TomlRecord = Record<string, unknown>;

const KNOWN_CODEX_VALUE_OPTIONS = new Set([
	"-m",
	"--model",
	"-p",
	"--profile",
	"-C",
	"--cd",
	"-s",
	"--sandbox",
	"-a",
	"--ask-for-approval",
	"-c",
	"--config",
	"--remote",
	"--remote-auth-token-env",
	"--local-provider",
	"-i",
	"--image",
	"--enable",
	"--disable",
	"--add-dir",
]);

const KNOWN_CODEX_ATTACHED_SHORT_OPTIONS = ["-c", "-m", "-p", "-C", "-s", "-a", "-i"] as const;

const KNOWN_CODEX_BOOLEAN_FLAGS = new Set([
	"--full-auto",
	"--approve-for-me",
	"--dangerously-bypass-approvals-and-sandbox",
	"--strict-config",
	"--oss",
	"--search",
	"--no-alt-screen",
	"--no-daemon",
	"--worktree",
	"--dangerously-bypass-hook-trust",
	"--all",
	"--last",
	"--include-non-interactive",
	"-h",
	"--help",
	"-V",
	"--version",
]);

function isTomlRecord(value: unknown): value is TomlRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveUserHomeFromEnvironment(
	processEnv: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): string {
	const envHome = processEnv.HOME?.trim();
	if (envHome) {
		return envHome;
	}
	if (platform === "win32") {
		const envUserProfile = processEnv.USERPROFILE?.trim();
		if (envUserProfile) {
			return envUserProfile;
		}
	}
	return homedir();
}

function resolveAmbientCodexHomeDirectory(options?: {
	codexHome?: string;
	processEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}): string {
	const explicitHome = options?.codexHome?.trim();
	if (explicitHome) {
		return explicitHome;
	}
	const processEnv = options?.processEnv ?? process.env;
	const envHome = processEnv.CODEX_HOME?.trim();
	if (envHome) {
		return envHome;
	}
	return join(resolveUserHomeFromEnvironment(processEnv, options?.platform), ".codex");
}

function readTomlTableSync(filePath: string): TomlRecord | null {
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed: unknown = parse(raw);
		return isTomlRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function parseCodexContextWindowValue(value: unknown): number | null {
	const parsed = runtimeCodexModelContextWindowSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

function parseCodexAutoCompactTokenLimitValue(value: unknown): number | null {
	const parsed = runtimeCodexAutoCompactTokenLimitSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

interface ParsedKnownCodexCliPrefix {
	profileName?: string;
	explicitConfigOverrides: Map<string, string>;
}

/**
 * 仅解析已知 Codex 选项前缀；遇到 `--` 或未识别的 `-*` 选项立即停扫，
 * 遵守 `docs/codex-session-restart-additional-startup-arguments.md` 中未知后缀交由原生 CLI 判断的边界。
 */
function parseKnownCodexCliPrefix(args: readonly string[]): ParsedKnownCodexCliPrefix {
	let profileName: string | undefined;
	const explicitConfigOverrides = new Map<string, string>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined || arg === "--") {
			break;
		}
		if (!arg.startsWith("-") || arg === "-") {
			continue;
		}
		const attachedShortOption = KNOWN_CODEX_ATTACHED_SHORT_OPTIONS.find(
			(option) => arg.startsWith(option) && arg.length > option.length,
		);
		const equalsIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
		const option = attachedShortOption ?? (equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg);
		if (KNOWN_CODEX_VALUE_OPTIONS.has(option)) {
			const value = attachedShortOption
				? arg.slice(attachedShortOption.length).replace(/^=/u, "")
				: equalsIndex > 0
					? arg.slice(equalsIndex + 1)
					: args[++index];
			if (value === undefined) {
				break;
			}
			if (option === "-p" || option === "--profile") {
				if (/^[a-zA-Z0-9_-]+$/.test(value)) {
					profileName = value;
				}
			} else if (option === "-c" || option === "--config") {
				const configEqualsIndex = value.indexOf("=");
				if (configEqualsIndex > 0) {
					const key = value
						.slice(0, configEqualsIndex)
						.trim()
						.replace(/^["']|["']$/gu, "");
					explicitConfigOverrides.set(key, value.slice(configEqualsIndex + 1).trim());
				}
			} else if ((option === "-i" || option === "--image") && !attachedShortOption && equalsIndex < 0) {
				while (index + 1 < args.length && !args[index + 1]?.startsWith("-")) {
					index += 1;
				}
			}
			continue;
		}
		if (KNOWN_CODEX_BOOLEAN_FLAGS.has(option)) {
			continue;
		}
		// 遇到未识别的选项：余下参数原样交由原生 CLI 判定，不再猜测后续 token 的选项语义。
		break;
	}
	return { profileName, explicitConfigOverrides };
}

function parseExplicitTomlPositiveInteger(rawValue: string | undefined): number | null {
	if (!rawValue) {
		return null;
	}
	try {
		const parsed = parse(`v = ${rawValue}`);
		return parseCodexContextWindowValue(parsed.v);
	} catch {
		return null;
	}
}

/**
 * 只读解析宿主 Codex 配置（`config.toml` 顶层、顶层 `profile` 或显式 `-p` profile 覆写）中的
 * `model_context_window` 与 `model_auto_compact_token_limit`。
 * 缺失、无权限或语法损坏时安全回退为 null，不阻塞设置页或会话启动。
 */
export function readAmbientCodexContextWindowAutoCompactConfigSync(options?: {
	codexHome?: string;
	processEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	profileName?: string;
}): AmbientCodexContextWindowAutoCompactConfig {
	const codexHome = resolveAmbientCodexHomeDirectory(options);
	const rootTable = readTomlTableSync(join(codexHome, "config.toml"));
	let modelContextWindow = parseCodexContextWindowValue(rootTable?.[CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY]);
	let autoCompactTokenLimit = parseCodexAutoCompactTokenLimitValue(
		rootTable?.[CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY],
	);

	const rootDefaultProfileName = typeof rootTable?.profile === "string" ? rootTable.profile.trim() : undefined;
	const profileName = options?.profileName?.trim() || rootDefaultProfileName;
	if (profileName && /^[a-zA-Z0-9_-]+$/.test(profileName)) {
		const profilesTable = isTomlRecord(rootTable?.profiles) ? rootTable.profiles : null;
		const inlineProfileTable = isTomlRecord(profilesTable?.[profileName]) ? profilesTable[profileName] : null;
		const inlineWindow = parseCodexContextWindowValue(inlineProfileTable?.[CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY]);
		const inlineLimit = parseCodexAutoCompactTokenLimitValue(
			inlineProfileTable?.[CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY],
		);
		if (inlineWindow !== null) {
			modelContextWindow = inlineWindow;
		}
		if (inlineLimit !== null) {
			autoCompactTokenLimit = inlineLimit;
		}

		const externalProfileTable = readTomlTableSync(join(codexHome, `${profileName}.config.toml`));
		const externalWindow = parseCodexContextWindowValue(
			externalProfileTable?.[CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY],
		);
		const externalLimit = parseCodexAutoCompactTokenLimitValue(
			externalProfileTable?.[CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY],
		);
		if (externalWindow !== null) {
			modelContextWindow = externalWindow;
		}
		if (externalLimit !== null) {
			autoCompactTokenLimit = externalLimit;
		}
	}

	return {
		modelContextWindow,
		autoCompactTokenLimit,
	};
}

/**
 * 解析 Codex 启动时应注入的 `-c model_context_window=...` 与 `-c model_auto_compact_token_limit=...` 参数。
 *
 * 优先级（与 Antigravity / Claude 保持一致）：
 * 1. 本次启动参数中已显式携带的 `-c` 覆盖最高优；
 * 2. Kanban `config.json` 显式配置次优（显式 `null` 表示不传 `-c`，交回 `~/.codex/config.toml` 或 Codex 模型默认）；
 * 3. 未在 Kanban 显式配置时尊重宿主 `config.toml`（含顶层默认 `profile` 与 `-p` profile）；若宿主未配置，则应用 Kanban 默认（872K 窗口 / 600K 自动压缩），
 *    且当有效上下文窗口小于默认 600K（或已显式回退至未知默认窗口）时不强行注入高于窗口的默认压缩阈值。
 */
export function resolveCodexContextWindowAutoCompactCliArguments(input: {
	existingArgs: readonly string[];
	additionalRestartArgs?: readonly string[];
	policy?: CodexContextWindowAutoCompactPolicy;
	ambientConfig?: AmbientCodexContextWindowAutoCompactConfig;
	codexHome?: string;
	processEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}): string[] {
	// 对基础参数与单次重启参数**分别**解析已知前缀再合并，避免前段含 `--` 或未知选项时提前停扫、漏判重启参数里的 `-p` / `-c`。
	const parsedBasePrefix = parseKnownCodexCliPrefix(input.existingArgs);
	const parsedRestartPrefix = parseKnownCodexCliPrefix(input.additionalRestartArgs ?? []);
	const resolvedProfileName = parsedRestartPrefix.profileName ?? parsedBasePrefix.profileName;
	const explicitConfigOverrides = new Map<string, string>(parsedBasePrefix.explicitConfigOverrides);
	for (const [key, value] of parsedRestartPrefix.explicitConfigOverrides) {
		explicitConfigOverrides.set(key, value);
	}
	const ambientConfig =
		input.ambientConfig ??
		readAmbientCodexContextWindowAutoCompactConfigSync({
			codexHome: input.codexHome,
			processEnv: input.processEnv,
			platform: input.platform,
			profileName: resolvedProfileName,
		});

	const cliArgs: string[] = [];
	const hasExplicitWindowArg = explicitConfigOverrides.has(CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY);
	const explicitWindowRawValue = explicitConfigOverrides.get(CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY);
	let effectiveModelContextWindow: number | null = null;

	if (hasExplicitWindowArg) {
		effectiveModelContextWindow =
			parseExplicitTomlPositiveInteger(explicitWindowRawValue) ?? ambientConfig.modelContextWindow;
	} else if (input.policy?.modelContextWindow.explicitlyConfigured) {
		if (input.policy.modelContextWindow.value !== null) {
			cliArgs.push("-c", `${CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY}=${input.policy.modelContextWindow.value}`);
			effectiveModelContextWindow = input.policy.modelContextWindow.value;
		} else {
			effectiveModelContextWindow = ambientConfig.modelContextWindow;
		}
	} else if (ambientConfig.modelContextWindow !== null) {
		effectiveModelContextWindow = ambientConfig.modelContextWindow;
	} else {
		const fallbackWindow = input.policy ? input.policy.modelContextWindow.value : DEFAULT_CODEX_MODEL_CONTEXT_WINDOW;
		if (fallbackWindow !== null) {
			cliArgs.push("-c", `${CODEX_MODEL_CONTEXT_WINDOW_CONFIG_KEY}=${fallbackWindow}`);
			effectiveModelContextWindow = fallbackWindow;
		}
	}

	if (explicitConfigOverrides.has(CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY)) {
		return cliArgs;
	}
	if (input.policy?.autoCompactTokenLimit.explicitlyConfigured) {
		if (input.policy.autoCompactTokenLimit.value !== null) {
			cliArgs.push("-c", `${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=${input.policy.autoCompactTokenLimit.value}`);
		}
		return cliArgs;
	}
	if (ambientConfig.autoCompactTokenLimit !== null) {
		return cliArgs;
	}
	const fallbackLimit = input.policy
		? input.policy.autoCompactTokenLimit.value
		: DEFAULT_CODEX_AUTO_COMPACT_TOKEN_LIMIT;
	if (fallbackLimit !== null && effectiveModelContextWindow !== null && effectiveModelContextWindow >= fallbackLimit) {
		cliArgs.push("-c", `${CODEX_AUTO_COMPACT_TOKEN_LIMIT_CONFIG_KEY}=${fallbackLimit}`);
	}
	return cliArgs;
}
