import type { DeviceAccountUsage } from "../core/device-account-usage-contract";
import { parseEpochMs, resolveCodexAccountIdentity } from "./probes/codex-quota-probe";

const DEFAULT_SHORT_MINUTES = 300;
const WEEK_MINUTES = 7 * 24 * 60;
const MAX_SAMPLE_AGE_MS = 2 * 60 * 60_000;

// 不把未知的后端文本（包括错误、账号 ID 和自定义模型名称）透传到设备摘要。
const plans = new Set([
	"free",
	"go",
	"plus",
	"pro",
	"prolite",
	"promax",
	"team",
	"business",
	"enterprise",
	"edu",
	"edu_plus",
	"edu_pro",
	"sci",
	"sci_plus",
	"ent26",
	"self_serve_business_prolite",
	"self_serve_business_usage_based",
	"enterprise_cbp_automation",
	"enterprise_cbp_usage_based",
]);

function record(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function resetIso(value: unknown): string | null {
	const timestamp = parseEpochMs(value);
	if (timestamp == null || timestamp <= 0) return null;
	const date = new Date(timestamp);
	return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function windowCandidate(raw: unknown) {
	const value = record(raw);
	if (!value) return null;
	const percent = value.usedPercent ?? value.used_percent;
	const minutes = value.windowDurationMins ?? value.window_duration_mins ?? value.window_minutes ?? null;
	if (minutes !== null && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes <= 0)) return null;
	const metric =
		typeof percent === "number" && percent >= 0 && percent <= 100
			? {
					utilizationPercent: percent,
					isPrecise: !Number.isInteger(percent),
					resetsAtIso: resetIso(value.resetsAt ?? value.resets_at),
				}
			: null;
	return metric ? { minutes, metric } : null;
}

// 时长优先于槽位。一个窗口省略时长时，先看另一个窗口是否已经占用了它的默认档位。
function projectWindows(limits: Record<string, unknown>) {
	const primary = windowCandidate(limits.primary);
	const secondary = windowCandidate(limits.secondary);
	const short = (minutes: number | null | undefined) => minutes != null && minutes < 1440;
	const candidates = [primary, secondary];
	const explicitShort = candidates.find((item) => short(item?.minutes));
	const explicitWeek = candidates.find((item) => item?.minutes === WEEK_MINUTES);
	const defaultShort = explicitWeek === primary && primary ? secondary : primary;
	const defaultWeek = explicitShort === secondary && secondary ? primary : secondary;
	const hourly = explicitShort ?? (defaultShort?.minutes == null ? defaultShort : null);
	const weekly = explicitWeek ?? (defaultWeek?.minutes == null ? defaultWeek : null);
	return {
		shortWindowMinutes: hourly ? (hourly.minutes ?? DEFAULT_SHORT_MINUTES) : null,
		fiveHour: hourly?.metric ?? null,
		sevenDay: weekly?.metric ?? null,
	};
}

type Sample = ReturnType<typeof projectWindows> & {
	accountFingerprint: string;
	sampledAtEpochMs: number;
	planTier: string | null;
	previousSample?: boolean;
};

// 只留本机在跨实例合并前收到的最近一次脱敏读数。设备查询绝不发起探测、选主或券查询。
export class CodexDeviceUsage {
	private sample: Sample | null = null;

	constructor(
		private readonly enabled: () => boolean,
		private readonly now: () => number,
	) {}

	private currentAccount() {
		const credentials = this.enabled() ? resolveCodexAccountIdentity() : null;
		const status = !credentials
			? "disabled"
			: !credentials.hasValidLocalCredentials
				? "no_credentials"
				: !credentials.accountIdHeader
					? "unidentified"
					: "signed_in";
		// 无账号 ID 时，路径散列不能代表跨设备身份。同号续期不清空已确认归属的读数。
		const fingerprint = status === "signed_in" && credentials ? credentials.accountFingerprint : null;
		if (this.sample?.accountFingerprint !== fingerprint) this.sample = null;
		return { credentials, status, fingerprint } as const;
	}

	readonly observe = ({
		accountFingerprint,
		payload,
		sampledAtEpochMs,
		credentialsAtStart,
		transportFailed,
	}: {
		accountFingerprint: string;
		payload: unknown;
		sampledAtEpochMs: number;
		credentialsAtStart?: number;
		transportFailed?: boolean;
	}): void => {
		if (
			!this.enabled() ||
			!Number.isSafeInteger(sampledAtEpochMs) ||
			sampledAtEpochMs < 0 ||
			sampledAtEpochMs > this.now()
		)
			return;
		const { credentials, fingerprint } = this.currentAccount();
		// 回扫到的旧 rollout、其他 profile 和切号前启动的在途 RPC 都不能归给新账号。
		if (
			!credentials ||
			fingerprint !== accountFingerprint ||
			(this.sample && this.sample.sampledAtEpochMs > sampledAtEpochMs)
		)
			return;
		const result = record(payload);
		const owner = result?.accountId ?? result?.account_id;
		if (owner != null && owner !== credentials.accountIdHeader) return;
		if (transportFailed) {
			if (this.sample) this.sample.previousSample = true;
			return;
		}
		// A → B → A 可能发生在两次扫描之间。无归属证据的旧日志或凭据变动期间的 RPC 不能移植到当前账号。
		if (owner == null) {
			if (sampledAtEpochMs < Math.floor(credentials.credentialsUpdatedAtEpochMs ?? 0)) return;
			if (credentialsAtStart != null && credentialsAtStart !== credentials.credentialsUpdatedAtEpochMs) return;
		}
		const buckets = record(result?.rateLimitsByLimitId ?? result?.rate_limits_by_limit_id);
		const limits = record(buckets?.codex ?? result?.rateLimits ?? result?.rate_limits ?? result);
		const limitId = limits?.limitId ?? limits?.limit_id;
		if (limitId != null && limitId !== "codex") return;
		const windows = limits && projectWindows(limits);
		if (!limits || !windows || (!windows.fiveHour && !windows.sevenDay)) {
			this.sample = null;
			return;
		}
		const plan = limits.planType ?? limits.plan_type;
		this.sample = {
			accountFingerprint,
			sampledAtEpochMs,
			planTier: typeof plan === "string" && plans.has(plan.toLowerCase()) ? plan : null,
			...windows,
		};
	};

	readonly read = (): DeviceAccountUsage => {
		const { status, fingerprint: accountFingerprint } = this.currentAccount();
		const now = this.now();
		if (this.sample && now - this.sample.sampledAtEpochMs > MAX_SAMPLE_AGE_MS) this.sample = null;
		const current = (window: DeviceAccountUsage["fiveHour"]) =>
			window?.resetsAtIso && Date.parse(window.resetsAtIso) <= now ? null : window;
		const fiveHour = current(this.sample?.fiveHour ?? null);
		const sevenDay = current(this.sample?.sevenDay ?? null);
		const sample = fiveHour || sevenDay ? this.sample : null;
		return {
			providerId: "codex",
			accountFingerprint,
			maskedEmail: null,
			planTier: sample?.planTier ?? null,
			sampledAtEpochMs: sample?.sampledAtEpochMs ?? null,
			fiveHour,
			sevenDay,
			codex: {
				status,
				shortWindowMinutes: sample?.shortWindowMinutes ?? null,
				...(sample?.previousSample && { previousSample: true }),
			},
		};
	};
}
