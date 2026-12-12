import { DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE } from "../core/api-contract";

export const ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY = "AGY_CLI_AUTO_COMPACT_OVERRIDE";

export interface AntigravityAutoCompactOverridePolicy {
	value: string | null;
	explicitlyConfigured: boolean;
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

export function readAmbientAntigravityAutoCompactOverrideEnvValue(
	processEnv: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | null {
	const caseInsensitive = platform === "win32";
	const matchingKeys = findMatchingEnvKeys(processEnv, ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY, caseInsensitive);
	for (const key of matchingKeys) {
		const trimmed = processEnv[key]?.trim();
		if (trimmed) {
			return trimmed;
		}
	}
	return null;
}

export function resolveAntigravityAutoCompactOverrideEnv(input: {
	requestEnv?: Record<string, string | undefined>;
	processEnv?: NodeJS.ProcessEnv;
	policy?: AntigravityAutoCompactOverridePolicy;
	platform?: NodeJS.Platform;
}): Record<string, string | undefined> {
	const platform = input.platform ?? process.platform;
	const caseInsensitive = platform === "win32";
	const ambientEnv = input.processEnv ?? process.env;
	const ambientMatchingKeys = findMatchingEnvKeys(
		ambientEnv,
		ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY,
		caseInsensitive,
	);
	const requestMatchingKeys = findMatchingEnvKeys(
		input.requestEnv,
		ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY,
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
		patch[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = undefined;
		return patch;
	};

	// 1. Per-launch caller env always wins if explicitly provided.
	if (requestMatchingKeys.length > 0 && input.requestEnv) {
		const lastKey = requestMatchingKeys[requestMatchingKeys.length - 1];
		const explicitRequestValue = lastKey ? input.requestEnv[lastKey] : undefined;
		const patch = buildClearedVariantKeys();
		if (explicitRequestValue !== undefined) {
			patch[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = explicitRequestValue;
		}
		return patch;
	}
	// 2. Explicit config.json value (threshold string or explicit null to disable) wins over ambient process.env.
	if (input.policy?.explicitlyConfigured) {
		const patch = buildClearedVariantKeys();
		if (input.policy.value !== null) {
			patch[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = input.policy.value;
		}
		return patch;
	}
	// 3. No explicit config on disk: preserve non-empty ambient process.env if set; otherwise apply Kanban default.
	const ambientEnvValue = readAmbientAntigravityAutoCompactOverrideEnvValue(ambientEnv, platform);
	if (ambientEnvValue) {
		return {};
	}
	const fallbackValue = input.policy ? input.policy.value : DEFAULT_ANTIGRAVITY_AUTO_COMPACT_OVERRIDE;
	if (fallbackValue === null) {
		return {};
	}
	const patch = buildClearedVariantKeys();
	patch[ANTIGRAVITY_CLI_AUTO_COMPACT_OVERRIDE_ENV_KEY] = fallbackValue;
	return patch;
}
