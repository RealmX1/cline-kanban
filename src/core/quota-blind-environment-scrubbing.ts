// Quota-Blind 防线 L2：Working Agent 子进程（PTY 与 ACP）环境变量强制清洗清单。
// 有意放在 src/core/ 而非 src/subscription-quota/：终端启动器与 ACP 启动器可以导入本清洗清单，
// 同时受 biome noRestrictedImports 静态门禁约束，绝不导入任何订阅配额实现模块。

export const KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME = "KANBAN_QUOTA_OBSERVER_TOKEN" as const;
export const KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME = "KANBAN_QUOTA_OBSERVER_TOKEN_FILE" as const;
export const KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME = "KANBAN_QUOTA_CONTROL_PLANE_ROOT" as const;
export const KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS_ENV_NAME = "KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS" as const;
export const KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME =
	"KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS" as const;
export const KANBAN_QUOTA_FORECAST_SNAPSHOT_PATH_ENV_NAME = "KANBAN_QUOTA_FORECAST_SNAPSHOT_PATH" as const;

export const QUOTA_CONTROL_PLANE_SCRUBBED_ENV_KEYS: readonly string[] = [
	"KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT",
	"KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED",
	KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME,
	KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME,
	KANBAN_QUOTA_CONTROL_PLANE_ROOT_ENV_NAME,
	KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS_ENV_NAME,
	KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME,
	KANBAN_QUOTA_FORECAST_SNAPSHOT_PATH_ENV_NAME,
];

const QUOTA_ENV_KEY_PATTERN = /(^|_)(KANBAN_QUOTA|QUOTA_OBSERVER|QUOTA_FORECAST|QUOTA_CONTROL_PLANE)(_|$)/u;

export function isQuotaControlPlaneSensitiveEnvKey(key: string): boolean {
	return QUOTA_CONTROL_PLANE_SCRUBBED_ENV_KEYS.includes(key) || QUOTA_ENV_KEY_PATTERN.test(key);
}

/**
 * 从 Working Agent 子进程环境中剥离所有订阅配额控制面相关变量。
 * 返回一个新对象（不会原地修改入参或 process.env）。
 */
export function scrubQuotaControlPlaneEnvironmentVariables<T extends Record<string, string | undefined>>(
	env: T,
): Record<string, string | undefined> {
	const cleaned: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) {
			continue;
		}
		if (isQuotaControlPlaneSensitiveEnvKey(key)) {
			continue;
		}
		cleaned[key] = value;
	}
	return cleaned;
}
