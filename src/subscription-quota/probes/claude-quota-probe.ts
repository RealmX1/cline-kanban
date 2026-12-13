import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
	ClaudeStatusLineRateLimitsIngestInput,
	SubscriptionQuotaOverflowBalance,
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaRawPoolObservation,
	SubscriptionQuotaWindowSnapshot,
} from "../../core/subscription-quota-contract";
import { computeSubscriptionAccountFingerprint } from "../quota-control-plane-storage";

// 适配自 orca (MIT License, Copyright (c) 2026 Lovecast Inc.) 的 Claude Code 配额只读采集策略：
// 1. 优先被动摄取 Claude Code statusline stdin 的 five_hour / seven_day（零额外请求、免疫 429）；
// 2. 低频 OAuth 只读请求（GET https://api.anthropic.com/api/oauth/usage）用于补全 statusline 不带的
//    fableWeekly 专属周限窗口与空闲期状态；
// 3. F22：支持 .credentials.json + macOS Keychain 只读回退（security find-generic-password），绝不代刷令牌；
// 4. F12：优先用凭据内的权威账户标识（accountUuid/organizationUuid/email/JWT sub）生成跨设备一致指纹。

const execFileAsync = promisify(execFile);
const CLAUDE_OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_API_TIMEOUT_MS = 10_000;
const KEYCHAIN_READ_TIMEOUT_MS = 2_500;
const CLAUDE_SESSION_WINDOW_MINUTES = 300;
const CLAUDE_WEEKLY_WINDOW_MINUTES = 10_080;
const LIVE_SESSION_FRESHNESS_MS = 5 * 60_000;

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readFiniteNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function parseEpochMs(value: unknown): number | null {
	const numeric = readFiniteNumber(value);
	if (numeric !== null) {
		return numeric < 10_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric);
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

function extractJwtSubjectClaim(token: string | null): string | null {
	if (!token) {
		return null;
	}
	const parts = token.split(".");
	if (parts.length < 2 || !parts[1]) {
		return null;
	}
	try {
		const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		for (const key of ["account_uuid", "organization_uuid", "sub", "email"]) {
			if (typeof decoded[key] === "string" && decoded[key].trim().length > 0) {
				return `${key}:${decoded[key].trim()}`;
			}
		}
	} catch {
		// non-JWT opaque token
	}
	return null;
}

export function normalizeClaudeConfigDirectory(configDir?: string | null): string {
	const raw = configDir?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
	return resolve(raw);
}

export interface ClaudeOAuthCredentialReadResult {
	accessToken: string | null;
	isExpired: boolean;
	hasCredentials: boolean;
	accountFingerprint: string;
	credentialSource: "credentials_file" | "macos_keychain" | "none";
}

function parseClaudeCredentialsJson(
	rawText: string,
	fallbackConfigDir: string,
): ClaudeOAuthCredentialReadResult | null {
	try {
		const raw = JSON.parse(rawText) as Record<string, unknown>;
		const oauth = asRecord(raw.claudeAiOauth) ?? raw;
		const accessToken =
			typeof oauth.accessToken === "string" && oauth.accessToken.trim().length > 0
				? oauth.accessToken.trim()
				: typeof oauth.access_token === "string" && oauth.access_token.trim().length > 0
					? oauth.access_token.trim()
					: null;
		const expiresAtMs = parseEpochMs(oauth.expiresAt ?? oauth.expires_at);
		const isExpired = expiresAtMs !== null && expiresAtMs <= Date.now() + 5_000;

		const canonicalAccountId =
			(typeof oauth.accountUuid === "string" && oauth.accountUuid.trim() && `acct:${oauth.accountUuid.trim()}`) ||
			(typeof oauth.organizationUuid === "string" &&
				oauth.organizationUuid.trim() &&
				`org:${oauth.organizationUuid.trim()}`) ||
			(typeof oauth.email === "string" && oauth.email.trim() && `email:${oauth.email.trim()}`) ||
			extractJwtSubjectClaim(accessToken) ||
			`config-dir:${fallbackConfigDir}`;

		return {
			accessToken,
			isExpired,
			hasCredentials: accessToken !== null,
			accountFingerprint: computeSubscriptionAccountFingerprint("claude", canonicalAccountId),
			credentialSource: "credentials_file",
		};
	} catch {
		return null;
	}
}

// R8：缓存近期通过 Keychain/文件异步解析出的 Claude 凭证身份（60s TTL），
// 使同步选主、statusline 归属与对端凭据声明在仅使用 macOS Keychain 时与主动 HTTP 探针保持同一账号指纹。
const CLAUDE_CREDENTIAL_CACHE_TTL_MS = 60_000;
const cachedClaudeCredentialsByConfigDir = new Map<
	string,
	{ creds: ClaudeOAuthCredentialReadResult; cachedAtEpochMs: number }
>();

export function resetClaudeCredentialCacheForTests(): void {
	cachedClaudeCredentialsByConfigDir.clear();
}

export function readClaudeOAuthAccessTokenReadOnly(configDir?: string | null): ClaudeOAuthCredentialReadResult {
	const dir = normalizeClaudeConfigDirectory(configDir);
	const credentialsPath = join(dir, ".credentials.json");
	if (existsSync(credentialsPath)) {
		// R15：保护文件读取异常（如 EISDIR / EACCES / 并发替换），绝不让单个供应商异常中断整轮刷新。
		try {
			const parsed = parseClaudeCredentialsJson(readFileSync(credentialsPath, "utf8"), dir);
			if (parsed) {
				cachedClaudeCredentialsByConfigDir.set(dir, { creds: parsed, cachedAtEpochMs: Date.now() });
				return parsed;
			}
		} catch {
			// fall through to cached keychain or empty fallback
		}
	}
	const cached = cachedClaudeCredentialsByConfigDir.get(dir);
	if (cached && Date.now() - cached.cachedAtEpochMs < CLAUDE_CREDENTIAL_CACHE_TTL_MS && cached.creds.hasCredentials) {
		return cached.creds;
	}
	return {
		accessToken: null,
		isExpired: false,
		hasCredentials: false,
		accountFingerprint: computeSubscriptionAccountFingerprint("claude", `config-dir:${dir}`),
		credentialSource: "none",
	};
}

/**
 * F22 + R8：在 macOS 上当 ~/.claude/.credentials.json 不存在时，只读查询系统 Keychain（"Claude Code-credentials"），
 * 绝不写入或刷新 Keychain；解析成功后写入短时内存缓存供同步调用方复用同一权威账号指纹。
 */
export async function readClaudeOAuthCredentialsWithKeychainFallbackReadOnly(options?: {
	configDir?: string | null;
	readKeychainSecret?: (serviceName: string) => Promise<string | null>;
}): Promise<ClaudeOAuthCredentialReadResult> {
	const dir = normalizeClaudeConfigDirectory(options?.configDir);
	const fromFile = readClaudeOAuthAccessTokenReadOnly(dir);
	if (fromFile.hasCredentials && fromFile.credentialSource === "credentials_file") {
		return fromFile;
	}
	const isDefaultDir = dir === resolve(join(homedir(), ".claude"));
	if (!isDefaultDir && !options?.readKeychainSecret) {
		return fromFile;
	}
	if (process.platform !== "darwin" && !options?.readKeychainSecret) {
		return fromFile;
	}
	const keychainReader =
		options?.readKeychainSecret ??
		(async (serviceName: string) => {
			try {
				const { stdout } = await execFileAsync("security", ["find-generic-password", "-s", serviceName, "-w"], {
					timeout: KEYCHAIN_READ_TIMEOUT_MS,
					maxBuffer: 256 * 1024,
				});
				return stdout.trim() || null;
			} catch {
				return null;
			}
		});

	const secretText = await keychainReader("Claude Code-credentials");
	if (!secretText) {
		return fromFile;
	}
	const parsed = parseClaudeCredentialsJson(secretText, dir);
	if (!parsed) {
		return fromFile;
	}
	const resolved: ClaudeOAuthCredentialReadResult = { ...parsed, credentialSource: "macos_keychain" };
	cachedClaudeCredentialsByConfigDir.set(dir, { creds: resolved, cachedAtEpochMs: Date.now() });
	return resolved;
}

export function computeClaudeAccountFingerprint(configDir?: string | null): string {
	return readClaudeOAuthAccessTokenReadOnly(configDir).accountFingerprint;
}

function mapClaudeWindow(
	raw: unknown,
	windowMinutes: number,
	windowId: string,
	label: string,
	kind: "session_5h" | "weekly",
): SubscriptionQuotaWindowSnapshot | null {
	const record = asRecord(raw);
	if (!record) {
		return null;
	}
	const rawPercent = readFiniteNumber(
		record.utilization ?? record.used_percentage ?? record.usedPercentage ?? record.percent,
	);
	if (rawPercent === null) {
		return null;
	}
	const usedPercent = clampPercent(rawPercent);
	const resetsAtEpochMs = parseEpochMs(record.resets_at ?? record.resetsAt);
	return {
		windowId,
		label,
		kind,
		usedPercent,
		remainingPercent: clampPercent(100 - usedPercent),
		windowMinutes,
		resetsAtEpochMs,
		resetDescription: resetsAtEpochMs !== null ? new Date(resetsAtEpochMs).toISOString() : null,
	};
}

function mapClaudeFableWeeklyWindow(data: Record<string, unknown>): SubscriptionQuotaWindowSnapshot | null {
	if (Array.isArray(data.limits)) {
		for (const item of data.limits) {
			const record = asRecord(item);
			if (!record || record.kind !== "weekly_scoped") {
				continue;
			}
			const scope = asRecord(record.scope);
			const model = asRecord(scope?.model);
			const displayName = typeof model?.display_name === "string" ? model.display_name.trim().toLowerCase() : "";
			if (displayName === "fable") {
				const mapped = mapClaudeWindow(
					{ used_percentage: record.percent, resets_at: record.resets_at },
					CLAUDE_WEEKLY_WINDOW_MINUTES,
					"claude-fable-weekly",
					"Claude Fable Weekly Limit",
					"weekly",
				);
				if (mapped) {
					return mapped;
				}
			}
		}
	}
	return (
		mapClaudeWindow(
			data.fable_weekly,
			CLAUDE_WEEKLY_WINDOW_MINUTES,
			"claude-fable-weekly",
			"Claude Fable Weekly Limit",
			"weekly",
		) ??
		mapClaudeWindow(
			data.fable_seven_day,
			CLAUDE_WEEKLY_WINDOW_MINUTES,
			"claude-fable-weekly",
			"Claude Fable Weekly Limit",
			"weekly",
		) ??
		mapClaudeWindow(
			data.seven_day_fable,
			CLAUDE_WEEKLY_WINDOW_MINUTES,
			"claude-fable-weekly",
			"Claude Fable Weekly Limit",
			"weekly",
		)
	);
}

function mapClaudeExtraUsage(data: Record<string, unknown>): SubscriptionQuotaOverflowBalance | null {
	const extra = asRecord(data.extra_usage);
	if (!extra) {
		return null;
	}
	const isEnabled = extra.is_enabled === true || extra.enabled === true;
	const spent = readFiniteNumber(extra.used_credits ?? extra.spent);
	const spendLimit = readFiniteNumber(extra.monthly_limit ?? extra.spend_limit);
	const spentPercent = readFiniteNumber(extra.utilization);
	return {
		unit: "currency",
		enabled: isEnabled,
		disabledReason: isEnabled ? null : "extra_usage_disabled",
		resetsAtEpochMs: null,
		balance: spendLimit !== null && spent !== null ? Math.max(0, spendLimit - spent) : null,
		currencyCode: typeof extra.currency === "string" && extra.currency.trim() ? extra.currency.trim() : "USD",
		spent,
		spendLimit,
		spentPercent: spentPercent !== null ? clampPercent(spentPercent) : null,
	};
}

export function parseRetryAfterMs(headerValue: string | null): number | null {
	if (!headerValue) {
		return null;
	}
	const trimmed = headerValue.trim();
	const seconds = Number(trimmed);
	if (Number.isFinite(seconds) && seconds > 0) {
		return Math.round(seconds * 1000);
	}
	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		const delta = parsedDate - Date.now();
		return delta > 0 ? delta : null;
	}
	return null;
}

export function parseClaudeOAuthUsagePayload(input: {
	payload: unknown;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const data = asRecord(input.payload);
	if (!data) {
		return null;
	}
	const session = mapClaudeWindow(
		data.five_hour,
		CLAUDE_SESSION_WINDOW_MINUTES,
		"claude-5h",
		"5h Session Window",
		"session_5h",
	);
	const weekly = mapClaudeWindow(
		data.seven_day,
		CLAUDE_WEEKLY_WINDOW_MINUTES,
		"claude-weekly",
		"Weekly Limit",
		"weekly",
	);
	const fableWeekly = mapClaudeFableWeeklyWindow(data);
	const extraUsage = mapClaudeExtraUsage(data);

	if (!session && !weekly && !fableWeekly) {
		return null;
	}

	const pools: SubscriptionQuotaRawPoolObservation[] = [
		{
			poolId: "default",
			poolLabel: "Claude Subscription",
			topWindow: weekly,
			secondaryWindow: session,
			intermediateWindows: [],
			resetCredits: [],
			overflowBalance: extraUsage,
			status: "ok",
			error: null,
			failureKind: null,
			retryAtEpochMs: null,
		},
	];

	if (fableWeekly) {
		pools.push({
			poolId: "fable",
			poolLabel: "Claude Fable Weekly Pool",
			topWindow: fableWeekly,
			secondaryWindow: session,
			intermediateWindows: [],
			resetCredits: [],
			overflowBalance: null,
			status: "ok",
			error: null,
			failureKind: null,
			retryAtEpochMs: null,
		});
	}

	return {
		providerId: "claude",
		accountFingerprint: input.accountFingerprint,
		planTierLabel: null,
		sampledAtEpochMs: input.sampledAtEpochMs,
		sourceKind: "active_http",
		samplingInstanceId: input.samplingInstanceId,
		pools,
	};
}

export function mergeClaudeStatusLineIngest(input: {
	ingest: ClaudeStatusLineRateLimitsIngestInput;
	previous: SubscriptionQuotaRawAccountObservation | null;
	samplingInstanceId: string;
	nowEpochMs: number;
	accountFingerprintOverride?: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const sampledAtEpochMs = input.ingest.sampledAtEpochMs ?? input.nowEpochMs;
	const accountFingerprint =
		input.accountFingerprintOverride ?? computeClaudeAccountFingerprint(input.ingest.configDir);
	const prevDefaultPool = input.previous?.pools.find((pool) => pool.poolId === "default") ?? null;
	const prevFablePool = input.previous?.pools.find((pool) => pool.poolId === "fable") ?? null;

	const freshSession = input.ingest.fiveHour
		? mapClaudeWindow(
				{
					used_percentage: input.ingest.fiveHour.usedPercentage,
					resets_at: input.ingest.fiveHour.resetsAtEpochMs ?? null,
				},
				CLAUDE_SESSION_WINDOW_MINUTES,
				"claude-5h",
				"5h Session Window",
				"session_5h",
			)
		: null;
	const freshWeekly = input.ingest.sevenDay
		? mapClaudeWindow(
				{
					used_percentage: input.ingest.sevenDay.usedPercentage,
					resets_at: input.ingest.sevenDay.resetsAtEpochMs ?? null,
				},
				CLAUDE_WEEKLY_WINDOW_MINUTES,
				"claude-weekly",
				"Weekly Limit",
				"weekly",
			)
		: null;

	const session = freshSession ?? prevDefaultPool?.secondaryWindow ?? null;
	const weekly = freshWeekly ?? prevDefaultPool?.topWindow ?? null;
	if (!session && !weekly) {
		return null;
	}

	const preservedRetryAt = prevDefaultPool?.retryAtEpochMs ?? null;
	const pools: SubscriptionQuotaRawPoolObservation[] = [
		{
			poolId: "default",
			poolLabel: "Claude Subscription",
			topWindow: weekly,
			secondaryWindow: session,
			intermediateWindows: [],
			resetCredits: [],
			overflowBalance: prevDefaultPool?.overflowBalance ?? null,
			status: "ok",
			error: null,
			failureKind: null,
			retryAtEpochMs: preservedRetryAt,
			sampledAtEpochMs,
		},
	];
	// R9：statusline 不含 Fable 周限；保留历史 Fable 池时必须保留其原始 sampledAtEpochMs，绝不刷新其陈旧年龄！
	if (prevFablePool) {
		pools.push({
			...prevFablePool,
			secondaryWindow: session ?? prevFablePool.secondaryWindow,
			sampledAtEpochMs: prevFablePool.sampledAtEpochMs ?? input.previous?.sampledAtEpochMs,
		});
	}

	return {
		providerId: "claude",
		accountFingerprint,
		planTierLabel: input.previous?.planTierLabel ?? null,
		sampledAtEpochMs,
		sourceKind: "statusline_stdin",
		samplingInstanceId: input.samplingInstanceId,
		isPartialSnapshot: true,
		pools,
	};
}

export function shouldSkipAutomatedClaudeOAuthPoll(
	previous: SubscriptionQuotaRawAccountObservation | null,
	nowEpochMs: number,
): boolean {
	if (!previous) {
		return false;
	}
	const defaultPool = previous.pools.find((pool) => pool.poolId === "default");
	if (defaultPool?.retryAtEpochMs && defaultPool.retryAtEpochMs > nowEpochMs) {
		return true;
	}
	const hasFablePool = previous.pools.some((pool) => pool.poolId === "fable");
	const isLiveFresh =
		previous.sourceKind === "statusline_stdin" &&
		defaultPool?.status === "ok" &&
		nowEpochMs - previous.sampledAtEpochMs < LIVE_SESSION_FRESHNESS_MS;
	return isLiveFresh && !hasFablePool;
}

export interface ProbeClaudeQuotaOptions {
	configDir?: string | null;
	samplingInstanceId: string;
	previous?: SubscriptionQuotaRawAccountObservation | null;
	forceBypassLiveDeferral?: boolean;
	fetchImpl?: typeof fetch;
	readKeychainSecret?: (serviceName: string) => Promise<string | null>;
	now?: () => number;
	signal?: AbortSignal;
}

export async function probeClaudeQuotaReadOnly(
	options: ProbeClaudeQuotaOptions,
): Promise<SubscriptionQuotaRawAccountObservation> {
	const now = options.now ?? Date.now;
	const nowEpochMs = now();

	if (
		!options.forceBypassLiveDeferral &&
		options.previous &&
		shouldSkipAutomatedClaudeOAuthPoll(options.previous, nowEpochMs)
	) {
		return options.previous;
	}

	const creds = await readClaudeOAuthCredentialsWithKeychainFallbackReadOnly({
		configDir: options.configDir,
		readKeychainSecret: options.readKeychainSecret,
	});
	const accountFingerprint = creds.accountFingerprint;

	if (!creds.hasCredentials || !creds.accessToken) {
		return {
			providerId: "claude",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Claude Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "unavailable",
					error: "未检测到 Claude OAuth 订阅凭据（可能使用 API Key 计费或尚未登录）。",
					failureKind: "missing_credentials",
					retryAtEpochMs: null,
				},
			],
		};
	}

	if (creds.isExpired) {
		return {
			providerId: "claude",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Claude Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: "Claude OAuth 令牌已过期，待下次运行 Claude 时由其自身刷新（监控器绝不代刷）。",
					failureKind: "stale_token",
					retryAtEpochMs: null,
				},
			],
		};
	}

	const fetchFn = options.fetchImpl ?? fetch;
	const timeoutSignal = AbortSignal.timeout(CLAUDE_API_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
	try {
		const response = await fetchFn(CLAUDE_OAUTH_USAGE_URL, {
			method: "GET",
			headers: {
				Authorization: `Bearer ${creds.accessToken}`,
				"anthropic-beta": "oauth-2025-04-20",
				"User-Agent": "claude-code/2.1.0",
				Accept: "application/json",
			},
			signal,
		});
		if (response.status === 429) {
			const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after")) ?? 5 * 60_000;
			const retryAtEpochMs = nowEpochMs + retryAfterMs;
			return {
				providerId: "claude",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Claude Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: "Claude OAuth usage 接口触发 429 限流，已按 Retry-After 退避。",
						failureKind: "rate_limited",
						retryAtEpochMs,
					},
				],
			};
		}
		if (response.status === 401 || response.status === 403) {
			return {
				providerId: "claude",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Claude Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: `Claude OAuth usage 认证失败（HTTP ${response.status}）。`,
						failureKind: response.status === 401 ? "stale_token" : "missing_scope",
						retryAtEpochMs: null,
					},
				],
			};
		}
		if (!response.ok) {
			return {
				providerId: "claude",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Claude Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: `Claude OAuth usage 请求失败（HTTP ${response.status}）。`,
						failureKind: response.status >= 500 ? "server" : "unknown",
						retryAtEpochMs: null,
					},
				],
			};
		}
		const payload = (await response.json()) as unknown;
		const parsed = parseClaudeOAuthUsagePayload({
			payload,
			sampledAtEpochMs: nowEpochMs,
			samplingInstanceId: options.samplingInstanceId,
			accountFingerprint,
		});
		if (!parsed) {
			return {
				providerId: "claude",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_http",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Claude Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: "Claude OAuth usage 返回格式无法解析。",
						failureKind: "parse",
						retryAtEpochMs: null,
					},
				],
			};
		}
		return parsed;
	} catch (error) {
		return {
			providerId: "claude",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_http",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Claude Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: error instanceof Error ? error.message : "Claude OAuth usage 请求异常。",
					failureKind: "network",
					retryAtEpochMs: null,
				},
			],
		};
	}
}
