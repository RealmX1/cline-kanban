import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaWindowSnapshot,
} from "../../core/subscription-quota-contract";
import { computeSubscriptionAccountFingerprint } from "../quota-control-plane-storage";

// 适配并改进自 orca (MIT License, Copyright (c) 2026 Lovecast Inc.) 的 kimi-fetcher.ts：
// 1. 只读读取 <KIMI_HOME>/credentials/kimi-code.json 中的 access_token，调用官方只读 GET ${base}/usages；
// 2. 严禁代刷或改写 kimi-code.json（Kimi 采用 15 分钟 TTL + refresh-token rotation，代刷会把活会话登出！）；
// 3. F12：优先用 JWT sub / user_id 计算跨设备一致账号指纹；
// 4. F20：结合套餐等级（旧版 Andante/Moderato/Allegretto vs 新版 Plus/Pro/Max/Ultra）与 resetTime 区分月限与周限。

const DEFAULT_KIMI_BASE_URL = "https://api.kimi.com/coding/v1";
const KIMI_API_TIMEOUT_MS = 10_000;
const SESSION_WINDOW_MINUTES = 300;
const WEEKLY_WINDOW_MINUTES = 10_080;
const MONTHLY_WINDOW_MINUTES = 43_200;
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60_000;
const LEGACY_WEEKLY_TIER_PATTERN = /\b(?:ANDANTE|MODERATO|ALLEGRETTO|ADAGIO|PRESTO)\b/iu;

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function toFiniteNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function extractJwtUserClaim(token: string | null): string | null {
	if (!token) {
		return null;
	}
	const parts = token.split(".");
	if (parts.length < 2 || !parts[1]) {
		return null;
	}
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		for (const key of ["sub", "uid", "user_id", "userId"]) {
			if (typeof payload[key] === "string" && payload[key].trim().length > 0) {
				return `${key}:${payload[key].trim()}`;
			}
		}
	} catch {
		// opaque token
	}
	return null;
}

function windowToMinutes(windowObj: Record<string, unknown> | null): number | null {
	const duration = toFiniteNumber(windowObj?.duration);
	if (duration === null || duration <= 0) {
		return null;
	}
	const unit = typeof windowObj?.timeUnit === "string" ? windowObj.timeUnit.toUpperCase() : "";
	if (unit.includes("MINUTE")) {
		return Math.round(duration);
	}
	if (unit.includes("HOUR")) {
		return Math.round(duration * 60);
	}
	if (unit.includes("DAY")) {
		return Math.round(duration * 60 * 24);
	}
	if (unit.includes("MONTH")) {
		return Math.round(duration * MONTHLY_WINDOW_MINUTES);
	}
	if (unit.includes("SECOND")) {
		return Math.max(1, Math.round(duration / 60));
	}
	return Math.round(duration);
}

function mapKimiDetailWindow(
	detail: Record<string, unknown> | null,
	windowMinutes: number,
	windowId: string,
	label: string,
	kind: SubscriptionQuotaWindowSnapshot["kind"],
): SubscriptionQuotaWindowSnapshot | null {
	if (!detail) {
		return null;
	}
	const limit = toFiniteNumber(detail.limit);
	let used = toFiniteNumber(detail.used);
	if (used === null) {
		const remaining = toFiniteNumber(detail.remaining);
		if (remaining !== null && limit !== null) {
			used = limit - remaining;
		}
	}
	if (limit === null || limit <= 0 || used === null) {
		return null;
	}
	const usedPercent = Math.min(100, Math.max(0, (used / limit) * 100));
	const resetRaw =
		typeof detail.resetTime === "string"
			? detail.resetTime
			: typeof detail.resetAt === "string"
				? detail.resetAt
				: null;
	const resetsAtEpochMs = resetRaw && Number.isFinite(Date.parse(resetRaw)) ? Date.parse(resetRaw) : null;
	return {
		windowId,
		label,
		kind,
		usedPercent,
		remainingPercent: Math.min(100, Math.max(0, 100 - usedPercent)),
		windowMinutes,
		resetsAtEpochMs,
		resetDescription: resetRaw,
	};
}

export function resolveKimiHomeDirectory(kimiHomePath?: string): string {
	return resolve(kimiHomePath?.trim() || process.env.KIMI_CODE_HOME?.trim() || join(homedir(), ".kimi"));
}

export interface KimiLocalCredentialReadResult {
	accessToken: string | null;
	expiresAtSec: number | null;
	hasFile: boolean;
	isFresh: boolean;
	accountFingerprint: string;
	parseError: string | null;
}

export function readKimiLocalCredentialsReadOnly(
	kimiHomePath?: string,
	nowEpochMs = Date.now(),
): KimiLocalCredentialReadResult {
	const kimiHome = resolveKimiHomeDirectory(kimiHomePath);
	const credentialsPath = join(kimiHome, "credentials", "kimi-code.json");
	const fallbackFingerprint = computeSubscriptionAccountFingerprint("kimi", `kimi-home:${kimiHome}`);
	if (!existsSync(credentialsPath)) {
		return {
			accessToken: null,
			expiresAtSec: null,
			hasFile: false,
			isFresh: false,
			accountFingerprint: fallbackFingerprint,
			parseError: null,
		};
	}
	try {
		const raw = JSON.parse(readFileSync(credentialsPath, "utf8")) as Record<string, unknown>;
		const accessToken =
			typeof raw.access_token === "string" && raw.access_token.trim().length > 0 ? raw.access_token.trim() : null;
		const expiresAtSec = toFiniteNumber(raw.expires_at);
		const isFresh =
			accessToken !== null && (expiresAtSec === null || expiresAtSec - Math.floor(nowEpochMs / 1000) > 5);
		const canonicalId =
			(typeof raw.user_id === "string" && raw.user_id.trim() && `uid:${raw.user_id.trim()}`) ||
			extractJwtUserClaim(accessToken) ||
			`kimi-home:${kimiHome}`;
		return {
			accessToken,
			expiresAtSec,
			hasFile: true,
			isFresh,
			accountFingerprint: computeSubscriptionAccountFingerprint("kimi", canonicalId),
			parseError: null,
		};
	} catch (error) {
		return {
			accessToken: null,
			expiresAtSec: null,
			hasFile: true,
			isFresh: false,
			accountFingerprint: fallbackFingerprint,
			parseError: error instanceof Error ? error.message : "无法解析 Kimi 凭据文件。",
		};
	}
}

export function computeKimiAccountFingerprint(kimiHomePath?: string): string {
	return readKimiLocalCredentialsReadOnly(kimiHomePath).accountFingerprint;
}

export function parseKimiUsageResponse(input: {
	payload: unknown;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const data = asRecord(input.payload);
	if (!data) {
		return null;
	}
	const userRecord = asRecord(data.user);
	const membershipRecord = asRecord(userRecord?.membership);
	const planTierLabel =
		typeof membershipRecord?.level === "string" && membershipRecord.level.trim().length > 0
			? membershipRecord.level.trim()
			: null;

	const subWindows: SubscriptionQuotaWindowSnapshot[] = [];
	if (Array.isArray(data.limits)) {
		for (let i = 0; i < data.limits.length; i += 1) {
			const entry = asRecord(data.limits[i]);
			const minutes = windowToMinutes(asRecord(entry?.window)) ?? SESSION_WINDOW_MINUTES;
			const kind: SubscriptionQuotaWindowSnapshot["kind"] =
				minutes >= 28 * 24 * 60
					? "monthly"
					: minutes >= 6 * 24 * 60
						? "weekly"
						: minutes >= 240 && minutes <= 360
							? "session_5h"
							: "custom";
			const label =
				kind === "session_5h"
					? "5h Rolling Window"
					: kind === "weekly"
						? "Weekly Window"
						: kind === "monthly"
							? "Monthly Limit"
							: `${minutes}m Window`;
			const mapped = mapKimiDetailWindow(asRecord(entry?.detail), minutes, `kimi-limit-${i}-${kind}`, label, kind);
			if (mapped) {
				subWindows.push(mapped);
			}
		}
	}

	const usageDetail = asRecord(data.usage);
	let topWindow: SubscriptionQuotaWindowSnapshot | null = null;
	if (usageDetail) {
		const explicitMinutes = windowToMinutes(asRecord(usageDetail.window));
		const resetRaw =
			typeof usageDetail.resetTime === "string"
				? usageDetail.resetTime
				: typeof usageDetail.resetAt === "string"
					? usageDetail.resetAt
					: null;
		const resetsAtMs = resetRaw && Number.isFinite(Date.parse(resetRaw)) ? Date.parse(resetRaw) : null;
		const hasWeeklySubWindow = subWindows.some((win) => win.kind === "weekly");
		const isMonthlyByHorizon = resetsAtMs !== null && resetsAtMs - input.sampledAtEpochMs > EIGHT_DAYS_MS;
		const isLegacyTier = planTierLabel !== null && LEGACY_WEEKLY_TIER_PATTERN.test(planTierLabel);
		const isWeeklyExplicit =
			explicitMinutes !== null && explicitMinutes >= 6 * 24 * 60 && explicitMinutes <= 8 * 24 * 60;
		const topKind: "monthly" | "weekly" =
			isWeeklyExplicit && !hasWeeklySubWindow
				? "weekly"
				: isMonthlyByHorizon || hasWeeklySubWindow
					? "monthly"
					: isLegacyTier && !isMonthlyByHorizon
						? "weekly"
						: explicitMinutes !== null && explicitMinutes <= 8 * 24 * 60
							? "weekly"
							: "monthly";
		const topMinutes = explicitMinutes ?? (topKind === "monthly" ? MONTHLY_WINDOW_MINUTES : WEEKLY_WINDOW_MINUTES);
		topWindow = mapKimiDetailWindow(
			usageDetail,
			topMinutes,
			topKind === "monthly" ? "kimi-monthly" : "kimi-weekly",
			topKind === "monthly" ? "Monthly Limit" : "Weekly Limit",
			topKind,
		);
	}

	let secondaryWindow: SubscriptionQuotaWindowSnapshot | null = null;
	for (const candidate of subWindows) {
		if (
			secondaryWindow === null ||
			Math.abs(candidate.windowMinutes - SESSION_WINDOW_MINUTES) <
				Math.abs(secondaryWindow.windowMinutes - SESSION_WINDOW_MINUTES)
		) {
			secondaryWindow = candidate;
		}
	}
	const intermediateWindows = subWindows.filter(
		(candidate) =>
			candidate !== secondaryWindow &&
			(!topWindow || candidate.windowMinutes < topWindow.windowMinutes) &&
			(!secondaryWindow || candidate.windowMinutes > secondaryWindow.windowMinutes),
	);

	if (!topWindow && !secondaryWindow) {
		return null;
	}

	return {
		providerId: "kimi",
		accountFingerprint: input.accountFingerprint,
		planTierLabel,
		sampledAtEpochMs: input.sampledAtEpochMs,
		sourceKind: "active_http",
		samplingInstanceId: input.samplingInstanceId,
		pools: [
			{
				poolId: "default",
				poolLabel: "Kimi Code Subscription",
				topWindow,
				secondaryWindow,
				intermediateWindows,
				resetCredits: [],
				overflowBalance: null,
				status: "ok",
				error: null,
				failureKind: null,
				retryAtEpochMs: null,
			},
		],
	};
}

export interface ProbeKimiQuotaOptions {
	kimiHomePath?: string;
	baseUrl?: string;
	samplingInstanceId: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
	signal?: AbortSignal;
}

export async function probeKimiQuotaReadOnly(
	options: ProbeKimiQuotaOptions,
): Promise<SubscriptionQuotaRawAccountObservation> {
	const now = options.now ?? Date.now;
	const nowEpochMs = now();
	const creds = readKimiLocalCredentialsReadOnly(options.kimiHomePath, nowEpochMs);
	const accountFingerprint = creds.accountFingerprint;

	if (!creds.hasFile) {
		return {
			providerId: "kimi",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Kimi Code Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "unavailable",
					error: "尚未登录 Kimi Code。",
					failureKind: "missing_credentials",
					retryAtEpochMs: null,
				},
			],
		};
	}

	if (creds.parseError) {
		return {
			providerId: "kimi",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Kimi Code Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: creds.parseError,
					failureKind: "parse",
					retryAtEpochMs: null,
				},
			],
		};
	}

	if (!creds.accessToken) {
		return {
			providerId: "kimi",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Kimi Code Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: "Kimi 凭据缺少 access_token。",
					failureKind: "missing_credentials",
					retryAtEpochMs: null,
				},
			],
		};
	}

	// 严格只读：绝不代刷 refresh_token，避免登出正在运行的 kimi 会话。
	if (!creds.isFresh) {
		return {
			providerId: "kimi",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Kimi Code Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: "Kimi 会话令牌已过期，等待下次运行 kimi 自动刷新（监控器绝不轮换 refresh_token）。",
					failureKind: "delegated_refresh_required",
					retryAtEpochMs: null,
				},
			],
		};
	}

	const baseUrl = (options.baseUrl ?? process.env.KIMI_CODE_BASE_URL?.trim() ?? DEFAULT_KIMI_BASE_URL).replace(
		/\/$/,
		"",
	);
	const fetchFn = options.fetchImpl ?? fetch;
	const timeoutSignal = AbortSignal.timeout(KIMI_API_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

	try {
		const response = await fetchFn(`${baseUrl}/usages`, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${creds.accessToken}`,
				Accept: "application/json",
			},
			signal,
		});
		if (response.status === 401 || response.status === 403) {
			return {
				providerId: "kimi",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Kimi Code Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: `Kimi usage 接口认证失败（HTTP ${response.status}）。`,
						failureKind: "stale_token",
						retryAtEpochMs: null,
					},
				],
			};
		}
		if (!response.ok) {
			return {
				providerId: "kimi",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Kimi Code Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: `Kimi usage 请求失败（HTTP ${response.status}）。`,
						failureKind: response.status === 429 ? "rate_limited" : response.status >= 500 ? "server" : "unknown",
						retryAtEpochMs: null,
					},
				],
			};
		}
		const payload = (await response.json()) as unknown;
		const parsed = parseKimiUsageResponse({
			payload,
			sampledAtEpochMs: nowEpochMs,
			samplingInstanceId: options.samplingInstanceId,
			accountFingerprint,
		});
		if (!parsed) {
			return {
				providerId: "kimi",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Kimi Code Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: "Kimi usage 响应不包含配额窗口。",
						failureKind: "parse",
						retryAtEpochMs: null,
					},
				],
			};
		}
		return parsed;
	} catch (error) {
		return {
			providerId: "kimi",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Kimi Code Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: error instanceof Error ? error.message : "Kimi usage 网络请求失败。",
					failureKind: "network",
					retryAtEpochMs: null,
				},
			],
		};
	}
}
