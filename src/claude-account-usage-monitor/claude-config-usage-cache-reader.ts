import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	ClaudeAccountUsageBreakdownRow,
	ClaudeAccountUsageExtraSpend,
	ClaudeAccountUsageReading,
	ClaudeAccountUsageScopedWeeklyLimit,
	ClaudeAccountUsageWindowMetric,
} from "../core/claude-account-usage-monitor-contract";

export interface ClaudeAccountDisplayInfo {
	accountUuid: string | null;
	emailAddress: string | null;
	organizationName: string | null;
	planTier: string | null;
}

export interface ClaudeConfigUsageCacheParseResult {
	accountInfo: ClaudeAccountDisplayInfo;
	reading: ClaudeAccountUsageReading | null;
}

export interface ClaudeConfigUsageCacheReadResult {
	configPath: string;
	exists: boolean;
	accountInfo: ClaudeAccountDisplayInfo;
	reading: ClaudeAccountUsageReading | null;
	readError: string | null;
}

const EMPTY_ACCOUNT_INFO: ClaudeAccountDisplayInfo = {
	accountUuid: null,
	emailAddress: null,
	organizationName: null,
	planTier: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampPercent(value: number): number {
	return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function parseWindowMetric(raw: unknown): ClaudeAccountUsageWindowMetric | null {
	if (!isRecord(raw)) {
		return null;
	}
	const precise = asFiniteNumber(raw.utilization_precise) ?? asFiniteNumber(raw.percent_precise);
	const coarse = asFiniteNumber(raw.utilization) ?? asFiniteNumber(raw.percent);
	const value = precise ?? coarse;
	if (value === null) {
		return null;
	}
	return {
		utilizationPercent: clampPercent(value),
		isPrecise: precise !== null,
		resetsAtIso: asNonEmptyString(raw.resets_at),
	};
}

function parseScopedWeeklyLimit(raw: unknown): ClaudeAccountUsageScopedWeeklyLimit | null {
	if (!isRecord(raw)) {
		return null;
	}
	const kind = asNonEmptyString(raw.kind);
	if (kind !== "weekly_scoped") {
		return null;
	}
	const metric = parseWindowMetric(raw);
	if (!metric) {
		return null;
	}
	const scope = isRecord(raw.scope) ? raw.scope : null;
	const model = scope && isRecord(scope.model) ? scope.model : null;
	const scopeLabel =
		asNonEmptyString(model?.display_name) ??
		asNonEmptyString(raw.display_name) ??
		asNonEmptyString(model?.id) ??
		asNonEmptyString(raw.id);
	if (!scopeLabel) {
		return null;
	}
	const scopeKey =
		asNonEmptyString(raw.id) ?? asNonEmptyString(model?.id) ?? scopeLabel.toLowerCase().replace(/[^a-z0-9]+/gu, "_");
	return {
		scopeKey,
		scopeLabel,
		utilizationPercent: metric.utilizationPercent,
		isPrecise: metric.isPrecise,
		resetsAtIso: metric.resetsAtIso,
	};
}

function parseSevenDayBreakdown(rawUtilization: Record<string, unknown>): ClaudeAccountUsageBreakdownRow[] {
	const breakdown = isRecord(rawUtilization.seven_day_breakdown) ? rawUtilization.seven_day_breakdown : null;
	const rawRows = breakdown && Array.isArray(breakdown.rows) ? breakdown.rows : [];
	const rows: ClaudeAccountUsageBreakdownRow[] = [];
	for (const entry of rawRows) {
		if (!isRecord(entry)) {
			continue;
		}
		const key = asNonEmptyString(entry.key);
		if (!key) {
			continue;
		}
		const displayName = asNonEmptyString(entry.display_name) ?? key;
		const percentOfLimit = asFiniteNumber(entry.percent_of_limit) ?? 0;
		const sharePercent = asFiniteNumber(entry.percent) ?? 0;
		rows.push({
			key,
			displayName,
			percentOfLimit: Math.max(0, Math.round(percentOfLimit * 10) / 10),
			sharePercent: Math.max(0, Math.round(sharePercent * 10) / 10),
		});
	}
	return rows;
}

function parseExtraUsageSpend(rawUtilization: Record<string, unknown>): ClaudeAccountUsageExtraSpend | null {
	const rawSpend = isRecord(rawUtilization.spend) ? rawUtilization.spend : null;
	if (!rawSpend) {
		return null;
	}
	const enabled = rawSpend.enabled === true;
	const used = isRecord(rawSpend.used) ? rawSpend.used : null;
	const usedAmountMinor = Math.max(0, asFiniteNumber(used?.amount_minor) ?? 0);
	const currency = asNonEmptyString(used?.currency);
	const exponentRaw = asFiniteNumber(used?.exponent);
	const exponent = exponentRaw !== null && Number.isInteger(exponentRaw) && exponentRaw >= 0 ? exponentRaw : null;
	const percentRaw = asFiniteNumber(rawSpend.percent);
	const percent = percentRaw !== null && percentRaw >= 0 ? Math.round(percentRaw * 10) / 10 : null;
	return {
		enabled,
		usedAmountMinor,
		currency,
		exponent,
		percent,
	};
}

export function resolveClaudeConfigDirectoryPath(
	env: NodeJS.ProcessEnv = process.env,
	homeDirectoryPath: string = homedir(),
): string {
	const override = env.CLAUDE_CONFIG_DIR?.trim();
	if (override) {
		return override;
	}
	return join(homeDirectoryPath, ".claude");
}

export function resolveClaudeConfigJsonPath(
	env: NodeJS.ProcessEnv = process.env,
	homeDirectoryPath: string = homedir(),
): string {
	const override = env.CLAUDE_CONFIG_DIR?.trim();
	if (override) {
		return join(override, ".claude.json");
	}
	return join(homeDirectoryPath, ".claude.json");
}

export function parseClaudeConfigUsageCacheObject(raw: unknown): ClaudeConfigUsageCacheParseResult {
	if (!isRecord(raw)) {
		return { accountInfo: EMPTY_ACCOUNT_INFO, reading: null };
	}

	const oauthAccount = isRecord(raw.oauthAccount) ? raw.oauthAccount : null;
	const accountInfo: ClaudeAccountDisplayInfo = {
		accountUuid: asNonEmptyString(oauthAccount?.accountUuid),
		emailAddress: asNonEmptyString(oauthAccount?.emailAddress),
		organizationName: asNonEmptyString(oauthAccount?.organizationName),
		planTier:
			asNonEmptyString(oauthAccount?.planDisplayName) ??
			asNonEmptyString(oauthAccount?.billingType) ??
			asNonEmptyString(oauthAccount?.organizationBillingType),
	};

	const cached = isRecord(raw.cachedUsageUtilization) ? raw.cachedUsageUtilization : null;
	if (!cached) {
		return { accountInfo, reading: null };
	}

	const fetchedAtMsRaw = asFiniteNumber(cached.fetchedAtMs);
	if (fetchedAtMsRaw === null || fetchedAtMsRaw < 0) {
		return { accountInfo, reading: null };
	}

	const utilization = isRecord(cached.utilization) ? cached.utilization : null;
	if (!utilization) {
		return { accountInfo, reading: null };
	}

	let fiveHour = parseWindowMetric(utilization.five_hour);
	let sevenDay = parseWindowMetric(utilization.seven_day);
	const scopedWeeklyLimits: ClaudeAccountUsageScopedWeeklyLimit[] = [];
	const seenScopedKeys = new Set<string>();

	const rawLimits = Array.isArray(utilization.limits) ? utilization.limits : [];
	for (const entry of rawLimits) {
		if (!isRecord(entry)) {
			continue;
		}
		const kind = asNonEmptyString(entry.kind);
		if (kind === "session" && !fiveHour) {
			fiveHour = parseWindowMetric(entry);
		} else if (kind === "weekly_all" && !sevenDay) {
			sevenDay = parseWindowMetric(entry);
		} else if (kind === "weekly_scoped") {
			const scoped = parseScopedWeeklyLimit(entry);
			if (scoped && !seenScopedKeys.has(scoped.scopeKey)) {
				seenScopedKeys.add(scoped.scopeKey);
				scopedWeeklyLimits.push(scoped);
			}
		}
	}

	const sevenDayBreakdown = parseSevenDayBreakdown(utilization);
	const extraUsageSpend = parseExtraUsageSpend(utilization);
	if (!fiveHour && !sevenDay && scopedWeeklyLimits.length === 0 && !extraUsageSpend) {
		return { accountInfo, reading: null };
	}

	const cachedAccountUuid = asNonEmptyString(cached.accountUuid);
	// 若已登录账号已切换、缓存仍残留旧账号的用量快照，则拒绝将旧用量挂到新账号名下，迫使探针拉取新账号实时数据。
	if (cachedAccountUuid && accountInfo.accountUuid && cachedAccountUuid !== accountInfo.accountUuid) {
		return { accountInfo, reading: null };
	}

	const accountUuid = cachedAccountUuid ?? accountInfo.accountUuid;
	return {
		accountInfo,
		reading: {
			fetchedAtEpochMs: Math.trunc(fetchedAtMsRaw),
			source: "claude_json_cache",
			accountUuid,
			emailAddress: accountInfo.emailAddress,
			organizationName: accountInfo.organizationName,
			planTier: accountInfo.planTier,
			fiveHour,
			sevenDay,
			scopedWeeklyLimits,
			sevenDayBreakdown,
			extraUsageSpend,
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref();
	});
}

export async function readClaudeConfigUsageCache(options?: {
	configJsonPath?: string;
	env?: NodeJS.ProcessEnv;
	homeDirectoryPath?: string;
	maxParseRetries?: number;
	retryDelayMs?: number;
}): Promise<ClaudeConfigUsageCacheReadResult> {
	const configPath = options?.configJsonPath ?? resolveClaudeConfigJsonPath(options?.env, options?.homeDirectoryPath);
	const maxParseRetries = Math.max(1, options?.maxParseRetries ?? 3);
	const retryDelayMs = Math.max(0, options?.retryDelayMs ?? 150);

	for (let attempt = 1; attempt <= maxParseRetries; attempt += 1) {
		try {
			const text = await readFile(configPath, "utf8");
			const parsed: unknown = JSON.parse(text);
			const result = parseClaudeConfigUsageCacheObject(parsed);
			return {
				configPath,
				exists: true,
				accountInfo: result.accountInfo,
				reading: result.reading,
				readError: null,
			};
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (code === "ENOENT") {
				return {
					configPath,
					exists: false,
					accountInfo: EMPTY_ACCOUNT_INFO,
					reading: null,
					readError: null,
				};
			}
			const isParseError = error instanceof SyntaxError;
			if (isParseError && attempt < maxParseRetries) {
				await sleep(retryDelayMs);
				continue;
			}
			return {
				configPath,
				exists: true,
				accountInfo: EMPTY_ACCOUNT_INFO,
				reading: null,
				readError: error instanceof Error ? error.message : String(error),
			};
		}
	}

	return {
		configPath,
		exists: false,
		accountInfo: EMPTY_ACCOUNT_INFO,
		reading: null,
		readError: "Failed to read Claude configuration JSON.",
	};
}
