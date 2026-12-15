import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW,
	type RuntimeClaudeAutoCompactWindowAmbientOverride,
	runtimeClaudeAutoCompactWindowSchema,
} from "../core/api-contract";

export const CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";

export interface ClaudeAutoCompactWindowPolicy {
	value: number | null;
	explicitlyConfigured: boolean;
}

const CLAUDE_TRACKING_MODEL_ALIAS_FAMILIES: Record<string, readonly string[]> = {
	opus: ["opus"],
	sonnet: ["sonnet"],
	haiku: ["haiku"],
	fable: ["fable"],
	opusplan: ["opus", "sonnet"],
};

function stripClaudeModelContextVariantSuffix(modelId: string): string {
	return modelId
		.trim()
		.replace(/\[[^\]]+\]$/u, "")
		.toLowerCase();
}

function findMatchingEnvKeys(
	env: Record<string, string | undefined> | undefined,
	targetKey: string,
	caseInsensitive: boolean,
): string[] {
	if (!env) {
		return [];
	}
	if (!caseInsensitive) {
		return Object.hasOwn(env, targetKey) ? [targetKey] : [];
	}
	const upperTarget = targetKey.toUpperCase();
	return Object.keys(env).filter((key) => key.toUpperCase() === upperTarget);
}

function resolveHomeDirectoryFromEnv(
	requestEnv: Record<string, string | undefined> | undefined,
	processEnv: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): string {
	const requestHome = requestEnv?.HOME?.trim();
	if (requestHome) {
		return requestHome;
	}
	if (platform === "win32") {
		const requestUserProfile = requestEnv?.USERPROFILE?.trim();
		if (requestUserProfile) {
			return requestUserProfile;
		}
	}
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

function resolveClaudeConfigDirectory(options?: {
	claudeConfigDir?: string;
	requestEnv?: Record<string, string | undefined>;
	processEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
}): string {
	const explicitDir = options?.claudeConfigDir?.trim();
	if (explicitDir) {
		return explicitDir;
	}
	const requestDir = options?.requestEnv?.CLAUDE_CONFIG_DIR?.trim();
	if (requestDir) {
		return requestDir;
	}
	const processEnv = options?.processEnv ?? process.env;
	const envDir = processEnv.CLAUDE_CONFIG_DIR?.trim();
	if (envDir) {
		return envDir;
	}
	return join(
		resolveHomeDirectoryFromEnv(options?.requestEnv, processEnv, options?.platform ?? process.platform),
		".claude",
	);
}

function parseSettingsJsonAutoCompactWindowValue(candidate: unknown): string | null {
	if (candidate === "auto") {
		return "auto";
	}
	const parsedNumber = runtimeClaudeAutoCompactWindowSchema.safeParse(candidate);
	return parsedNumber.success ? String(parsedNumber.data) : null;
}

function matchModelSettingsEntryForModelId(
	requestedModelId: string,
	modelEntries: readonly { modelKey: string; value: string }[],
	configuredDefaultModel: string | null,
): { modelKey: string; value: string } | null {
	const rawLower = requestedModelId.trim().toLowerCase();
	const strippedLower = stripClaudeModelContextVariantSuffix(requestedModelId);
	if (!strippedLower) {
		return null;
	}

	// 1. 优先精确匹配（先原样，再剥离 `[1m]` 等窗口变体后缀）
	const exactMatch =
		modelEntries.find((entry) => entry.modelKey.toLowerCase() === rawLower) ??
		modelEntries.find((entry) => stripClaudeModelContextVariantSuffix(entry.modelKey) === strippedLower);
	if (exactMatch) {
		return exactMatch;
	}

	// 2. 追踪别名（如 `opus` / `opus[1m]` / `sonnet` / `haiku` / `fable` / `opusplan`）按模型家族匹配
	const aliasFamilies = Object.hasOwn(CLAUDE_TRACKING_MODEL_ALIAS_FAMILIES, strippedLower)
		? CLAUDE_TRACKING_MODEL_ALIAS_FAMILIES[strippedLower]
		: undefined;
	if (!aliasFamilies) {
		return null;
	}
	const matchesAliasFamily = (modelKey: string): boolean => {
		const normalizedKey = stripClaudeModelContextVariantSuffix(modelKey);
		return aliasFamilies.some((family) => normalizedKey === family || normalizedKey.includes(`-${family}`));
	};
	if (configuredDefaultModel) {
		const defaultModelEntry = modelEntries.find(
			(entry) =>
				stripClaudeModelContextVariantSuffix(entry.modelKey) ===
					stripClaudeModelContextVariantSuffix(configuredDefaultModel) && matchesAliasFamily(entry.modelKey),
		);
		if (defaultModelEntry) {
			return defaultModelEntry;
		}
	}
	const familyMatches = modelEntries
		.filter((entry) => matchesAliasFamily(entry.modelKey))
		.sort((left, right) => right.modelKey.localeCompare(left.modelKey));
	return familyMatches[0] ?? null;
}

function readSettingsJsonAutoCompactWindowOverrideSync(options?: {
	claudeConfigDir?: string;
	requestEnv?: Record<string, string | undefined>;
	processEnv?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	modelId?: string | null;
}): RuntimeClaudeAutoCompactWindowAmbientOverride | null {
	const settingsPath = join(resolveClaudeConfigDirectory(options), "settings.json");
	try {
		const raw = readFileSync(settingsPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		const topLevelValue = parseSettingsJsonAutoCompactWindowValue(record.autoCompactWindow);
		const configuredDefaultModel =
			typeof record.model === "string" && record.model.trim().length > 0 ? record.model.trim() : null;

		const modelSettingsRaw = record.modelSettings;
		const modelEntries: Array<{ modelKey: string; value: string }> = [];
		if (typeof modelSettingsRaw === "object" && modelSettingsRaw !== null && !Array.isArray(modelSettingsRaw)) {
			for (const [modelKey, entry] of Object.entries(modelSettingsRaw as Record<string, unknown>)) {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
					continue;
				}
				const value = parseSettingsJsonAutoCompactWindowValue((entry as Record<string, unknown>).autoCompactWindow);
				if (value !== null) {
					modelEntries.push({ modelKey, value });
				}
			}
		}

		const normalizedRequestedModel = options?.modelId?.trim();
		const isSpecificRequestedModel =
			Boolean(normalizedRequestedModel) && normalizedRequestedModel?.toLowerCase() !== "default";
		if (isSpecificRequestedModel && normalizedRequestedModel) {
			const matchedModelEntry = matchModelSettingsEntryForModelId(
				normalizedRequestedModel,
				modelEntries,
				configuredDefaultModel,
			);
			if (matchedModelEntry) {
				return {
					value: matchedModelEntry.value,
					source: "settings_json_model",
					modelKey: matchedModelEntry.modelKey,
				};
			}
			if (topLevelValue !== null) {
				return {
					value: topLevelValue,
					source: "settings_json",
				};
			}
			return null;
		}

		// 未指定具体模型（设置页全局视图或 `--model default` 启动）：
		// 1. 优先顶层 `autoCompactWindow`；
		// 2. 若 `settings.json` 显式声明了非 default 的顶层 `model`，仅按该默认模型匹配（未命中返回 null，绝不误采无关小模型）；
		// 3. 若顶层既无 `autoCompactWindow` 也无明确默认 `model`，仅在存在模型级覆写时按字典序报出，供界面提示并避免静默覆盖。
		if (topLevelValue !== null) {
			return {
				value: topLevelValue,
				source: "settings_json",
			};
		}
		if (configuredDefaultModel && configuredDefaultModel.toLowerCase() !== "default") {
			const matchedDefault = matchModelSettingsEntryForModelId(configuredDefaultModel, modelEntries, null);
			if (matchedDefault) {
				return {
					value: matchedDefault.value,
					source: "settings_json_model",
					modelKey: matchedDefault.modelKey,
				};
			}
			return null;
		}
		if (modelEntries.length > 0) {
			const selected = [...modelEntries].sort((a, b) => a.modelKey.localeCompare(b.modelKey))[0];
			if (selected) {
				return {
					value: selected.value,
					source: "settings_json_model",
					modelKey: selected.modelKey,
				};
			}
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * 只读探测宿主侧 Claude Code 自动压缩窗口配置来源：
 * 1. 宿主环境变量 `CLAUDE_CODE_AUTO_COMPACT_WINDOW`（除非 `includeProcessEnv: false`）；
 * 2. 宿主 `~/.claude/settings.json` 顶层 `autoCompactWindow` 或模型专属 `modelSettings.<model>.autoCompactWindow`（兼容 `[1m]` 变体后缀与追踪别名）。
 */
export function readAmbientClaudeAutoCompactWindowOverrideSync(options?: {
	processEnv?: NodeJS.ProcessEnv;
	requestEnv?: Record<string, string | undefined>;
	platform?: NodeJS.Platform;
	claudeConfigDir?: string;
	modelId?: string | null;
	includeProcessEnv?: boolean;
}): RuntimeClaudeAutoCompactWindowAmbientOverride | null {
	const processEnv = options?.processEnv ?? process.env;
	const platform = options?.platform ?? process.platform;
	const caseInsensitive = platform === "win32";
	if (options?.includeProcessEnv !== false) {
		const matchingKeys = findMatchingEnvKeys(processEnv, CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY, caseInsensitive);
		for (const key of matchingKeys) {
			const trimmed = processEnv[key]?.trim();
			if (trimmed) {
				return {
					value: trimmed,
					source: "env",
				};
			}
		}
	}
	return readSettingsJsonAutoCompactWindowOverrideSync({
		claudeConfigDir: options?.claudeConfigDir,
		requestEnv: options?.requestEnv,
		processEnv,
		platform,
		modelId: options?.modelId,
	});
}

/**
 * 解析 Claude Code 启动时的 `CLAUDE_CODE_AUTO_COMPACT_WINDOW` 环境变量补丁（不改写宿主 `~/.claude/settings.json`）。
 *
 * 优先级：
 * 1. 本次启动 `requestEnv` 显式传值最高优；
 * 2. Kanban `config.json` 显式配置次优（非空数字注入环境变量，显式 `null` 清除继承环境变量以回退 `settings.json` / 模型默认）；
 * 3. 未显式配置时，若宿主环境变量或 `settings.json` 顶层/模型专属 `autoCompactWindow` 已配置，则原样继承不强压；否则注入 Kanban 默认 `600000`。
 */
export function resolveClaudeAutoCompactWindowEnv(input: {
	requestEnv?: Record<string, string | undefined>;
	processEnv?: NodeJS.ProcessEnv;
	policy?: ClaudeAutoCompactWindowPolicy;
	platform?: NodeJS.Platform;
	claudeConfigDir?: string;
	modelId?: string | null;
	ambientOverride?: RuntimeClaudeAutoCompactWindowAmbientOverride | null;
}): Record<string, string | undefined> {
	const platform = input.platform ?? process.platform;
	const caseInsensitive = platform === "win32";
	const ambientEnv = input.processEnv ?? process.env;
	const ambientMatchingKeys = findMatchingEnvKeys(
		ambientEnv,
		CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY,
		caseInsensitive,
	);
	const requestMatchingKeys = findMatchingEnvKeys(
		input.requestEnv,
		CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY,
		caseInsensitive,
	);
	const buildClearedVariantKeys = (): Record<string, string | undefined> => {
		const patch: Record<string, string | undefined> = {};
		for (const key of ambientMatchingKeys) {
			patch[key] = undefined;
		}
		for (const key of requestMatchingKeys) {
			patch[key] = undefined;
		}
		patch[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY] = undefined;
		return patch;
	};

	// 1. Per-launch caller env always wins if explicitly provided.
	if (requestMatchingKeys.length > 0 && input.requestEnv) {
		const lastKey = requestMatchingKeys[requestMatchingKeys.length - 1];
		const explicitRequestValue = lastKey ? input.requestEnv[lastKey] : undefined;
		const patch = buildClearedVariantKeys();
		if (explicitRequestValue !== undefined) {
			patch[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY] = explicitRequestValue;
		}
		return patch;
	}
	// 2. Explicit config.json value (token count or explicit null to defer to settings.json / model default) wins over ambient.
	if (input.policy?.explicitlyConfigured) {
		const patch = buildClearedVariantKeys();
		if (input.policy.value !== null) {
			patch[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY] = String(input.policy.value);
		}
		return patch;
	}
	// 3. No explicit config on disk: preserve ambient env or settings.json (top-level or matching modelSettings) if present; otherwise apply Kanban default.
	const ambientOverride =
		input.ambientOverride !== undefined
			? input.ambientOverride
			: readAmbientClaudeAutoCompactWindowOverrideSync({
					processEnv: ambientEnv,
					requestEnv: input.requestEnv,
					platform,
					claudeConfigDir: input.claudeConfigDir,
					modelId: input.modelId,
				});
	if (ambientOverride) {
		return {};
	}
	const fallbackValue = input.policy ? input.policy.value : DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW;
	if (fallbackValue === null) {
		return {};
	}
	const patch = buildClearedVariantKeys();
	patch[CLAUDE_CODE_AUTO_COMPACT_WINDOW_ENV_KEY] = String(fallbackValue);
	return patch;
}
