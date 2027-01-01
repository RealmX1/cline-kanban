// 跨设备 git 同步的按仓库配置：全部取自目标仓库的 git config，runtime 与 base-branch-sync skill 的 bash 脚本读同一份。
//
// 键（均在 `kanban.crossDeviceSync.*` 下，未设置时取默认）：
// - `publicRemote`：主线远端，默认 `origin`。main 的权威在这里。
// - `coordinationRemote`：私有伴生仓远端名；未设置表示没有协调远端，协调数据一律按「未知」处理。
// - `autoRefresh`：`false` 时关闭 runtime 对该仓库的自动 ff-only 拉取（定时拉取与新建任务工作树前的拉取）；默认开启。
// - `publishBaseOnLanding`：`true` 时 skill 的 Tier 1 落地先条件推送 publicRemote（见 skill 侧脚本）；runtime 只读展示。
// - `autoDeploy`：`true` 时 deploy-ready 前进后由 runtime 创建并启动「跟进部署」agent 任务；默认关闭。
// - `autoDeployAuthorizationQuote`：开启 autoDeploy 时用户登记的授权原话，随跟进任务交给 local deploy 请求。
// - `deployReadyPlatforms`：逗号分隔的必需平台，未配置时使用 DEFAULT_DEPLOY_READY_PLATFORM。
//   含不合法的项时整项视为无效（null），deploy-ready 不推进、分批不越过——绝不因拼写错误静默放开平台门禁。

import { stat } from "node:fs/promises";
import { runGit } from "../workspace/git-utils";

export const CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION = "kanban.crossDeviceSync";
/** 设为 1/true 时关闭本进程的全部自动拉取（定时与建工作树前）；测试进程默认设置。 */
export const CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME = "KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED";

export function isCrossDeviceAutoRefreshDisabledByEnvironment(): boolean {
	const raw = process.env[CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME]?.trim().toLowerCase();
	return raw === "1" || raw === "true";
}
// 列车会在服务部署前加载主仓源码。平台迁移必须等新平台通过验证后逐机显式配置。
export const DEFAULT_DEPLOY_READY_PLATFORM = "darwin-arm64-node22";
const DEFAULT_PUBLIC_REMOTE = "origin";

export interface CrossDeviceSyncConfig {
	publicRemote: string;
	coordinationRemote: string | null;
	autoRefresh: boolean;
	publishBaseOnLanding: boolean;
	autoDeploy: boolean;
	autoDeployAuthorizationQuote: string | null;
	/** null 表示配置写法无效（fail-closed）。 */
	deployReadyPlatforms: string[] | null;
	requiredValidationEnvironments: string[] | null;
	preferredValidationDevice: string | null;
	autoDeployIntervalMinutes: number | null;
}

/** git config 布尔值按 git 自己的写法解释；读不到或写法不认识时取默认。 */
function parseGitConfigBoolean(raw: string | undefined, fallback: boolean): boolean {
	if (raw === undefined) return fallback;
	const normalized = raw.trim().toLowerCase();
	if (["true", "yes", "on", "1"].includes(normalized)) return true;
	if (["false", "no", "off", "0"].includes(normalized)) return false;
	return fallback;
}

/** 逗号分隔的平台列表；任一项不合法时返回 null。 */
export function parseDeployReadyPlatforms(raw: string): string[] | null {
	const items = raw
		.split(",")
		.map((platformKey) => platformKey.trim())
		.filter(Boolean);
	return items.every((platformKey) => /^[A-Za-z0-9._-]+$/u.test(platformKey)) ? items : null;
}

/** 远端名只接受 git 合法且不会被当成选项的写法；不合法的配置按未设置处理。 */
function sanitizeRemoteName(raw: string | undefined): string | null {
	const trimmed = raw?.trim();
	if (!trimmed || trimmed.startsWith("-") || !/^[A-Za-z0-9._/-]+$/u.test(trimmed)) return null;
	return trimmed;
}

const DEFAULT_CONFIG: CrossDeviceSyncConfig = {
	publicRemote: DEFAULT_PUBLIC_REMOTE,
	coordinationRemote: null,
	autoRefresh: true,
	publishBaseOnLanding: false,
	autoDeploy: false,
	autoDeployAuthorizationQuote: null,
	deployReadyPlatforms: [DEFAULT_DEPLOY_READY_PLATFORM],
	requiredValidationEnvironments: [],
	preferredValidationDevice: null,
	autoDeployIntervalMinutes: 1440,
};

export function parseRequiredValidationEnvironments(raw: string): string[] | null {
	if (!raw.trim()) return [];
	const entries = raw.split(",").map((item) => item.trim());
	return entries.every((item) => /^[A-Za-z0-9._-]+:[0-9a-f]{64}:[0-9a-f]{64}$/u.test(item)) ? entries : null;
}

export function parseAutoDeployInterval(raw: string): number | null {
	const minutes = Number(raw);
	return /^[1-9][0-9]*$/u.test(raw) && Number.isSafeInteger(minutes * 60_000 + Date.now()) ? minutes : null;
}

export async function readCrossDeviceSyncConfig(
	repoPath: string,
	options: { requireReadable?: boolean } = {},
): Promise<CrossDeviceSyncConfig> {
	// 目录不存在时不启动 git（避免进程级 spawn 失败告警），按全默认处理。
	if (
		!(await stat(repoPath).then(
			(entry) => entry.isDirectory(),
			() => false,
		))
	) {
		if (options.requireReadable) throw new Error("无法读取跨设备同步仓库目录");
		return { ...DEFAULT_CONFIG };
	}
	const listed = await runGit(repoPath, [
		"config",
		"--null",
		"--get-regexp",
		`^${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION.replace(".", "\\.")}\\.`,
	]);
	// 跟进监控需要区分明确关闭和读取失败，后者不能据此消警。
	if (options.requireReadable && !listed.ok && (listed.exitCode !== 1 || listed.stderr || listed.stdout))
		throw new Error("无法读取跨设备同步配置");
	const values = new Map<string, string>();
	// 没有任何键时 git config 以 1 退出，按空配置处理。
	if (listed.ok) {
		for (const record of listed.stdout.split("\0")) {
			const newlineIndex = record.indexOf("\n");
			if (newlineIndex <= 0) continue;
			const key = record.slice(0, newlineIndex).toLowerCase();
			values.set(key, record.slice(newlineIndex + 1));
		}
	}
	const read = (name: string) => values.get(`${CROSS_DEVICE_SYNC_GIT_CONFIG_SECTION}.${name}`.toLowerCase());
	return {
		publicRemote: sanitizeRemoteName(read("publicRemote")) ?? DEFAULT_CONFIG.publicRemote,
		coordinationRemote: sanitizeRemoteName(read("coordinationRemote")),
		autoRefresh: parseGitConfigBoolean(read("autoRefresh"), DEFAULT_CONFIG.autoRefresh),
		publishBaseOnLanding: parseGitConfigBoolean(read("publishBaseOnLanding"), DEFAULT_CONFIG.publishBaseOnLanding),
		autoDeploy: parseGitConfigBoolean(read("autoDeploy"), DEFAULT_CONFIG.autoDeploy),
		autoDeployAuthorizationQuote: read("autoDeployAuthorizationQuote")?.trim() || null,
		deployReadyPlatforms: parseDeployReadyPlatforms(
			read("deployReadyPlatforms")?.trim() || DEFAULT_DEPLOY_READY_PLATFORM,
		),
		requiredValidationEnvironments: parseRequiredValidationEnvironments(read("requiredValidationEnvironments") ?? ""),
		preferredValidationDevice: read("preferredValidationDevice")?.trim() || null,
		autoDeployIntervalMinutes: parseAutoDeployInterval(read("autoDeployIntervalMinutes") ?? "1440"),
	};
}
