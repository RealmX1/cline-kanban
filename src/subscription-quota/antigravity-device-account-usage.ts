import { type DeviceAccountUsage, MAX_LOCAL_DEVICE_USAGE_ROWS } from "../core/device-account-usage-contract";
import {
	SUBSCRIPTION_QUOTA_PROVIDER_IDS,
	type SubscriptionQuotaRawAccountObservation,
	type SubscriptionQuotaWindowSnapshot,
} from "../core/subscription-quota-contract";
import {
	type ProbeAntigravityQuotaOptions,
	probeAntigravityQuotaReadOnly,
	resolveAntigravityAccountIdentity,
} from "./probes/antigravity-quota-probe";

// 共享响应受行数上限约束，给其他供应商各保留至少一行。
const groupLimit = MAX_LOCAL_DEVICE_USAGE_ROWS - (SUBSCRIPTION_QUOTA_PROVIDER_IDS.length - 1);

type Status = NonNullable<DeviceAccountUsage["antigravityStatus"]>;
type Identity = ReturnType<typeof resolveAntigravityAccountIdentity>;

function unknown(status: Status): DeviceAccountUsage[] {
	return [
		{
			providerId: "antigravity",
			antigravityStatus: status,
			accountFingerprint: null,
			maskedEmail: null,
			planTier: null,
			sampledAtEpochMs: null,
			fiveHour: null,
			sevenDay: null,
		},
	];
}

function metric(window: SubscriptionQuotaWindowSnapshot | null, kind: "session_5h" | "weekly") {
	if (window?.kind !== kind) return null;
	return {
		utilizationPercent: window.usedPercent,
		isPrecise: true,
		resetsAtIso: window.resetsAtEpochMs === null ? null : new Date(window.resetsAtEpochMs).toISOString(),
	};
}

// 使用模型组名，不传桶 ID、命令输出、计费信息或诊断。重复和截断后的同名组仍各占一行。
function groupLabel(name: string, index: number, seen: Set<string>) {
	const label = /^[\p{L}\p{N} .+_&()\-/,·]+$/u.test(name) ? name.slice(0, 100) : `模型组 ${index + 1}`;
	let unique = label;
	for (let n = 2; seen.has(unique); n++) unique = `${label.slice(0, 92)} (${n})`;
	seen.add(unique);
	return unique;
}

export function createAntigravityDeviceUsageReader(
	options: Pick<ProbeAntigravityQuotaOptions, "samplingInstanceId" | "runCommand" | "now">,
) {
	const now = options.now ?? Date.now;
	// 快捷窗、管理页和授权对端共享短期只读结果。仅缓存脱敏投影，切号或窗口重置后失效。
	let cache:
		| { fingerprint: string; expires: number; reading: Promise<DeviceAccountUsage[]>; rows?: DeviceAccountUsage[] }
		| undefined;

	let passive: { fingerprint: string; rows: DeviceAccountUsage[]; expires: number } | undefined;
	async function sample(identity: Identity): Promise<DeviceAccountUsage[]> {
		const signal = AbortSignal.timeout(8_000);
		const observation = await probeAntigravityQuotaReadOnly({ ...options, signal, forDeviceDisplay: true });
		if (signal.aborted) return unknown("unavailable");
		return project(identity, observation);
	}
	function project(identity: Identity, observation: SubscriptionQuotaRawAccountObservation): DeviceAccountUsage[] {
		if (observation.accountFingerprint !== identity.accountFingerprint) return unknown("unknown");
		const first = observation.pools[0];
		if (first && first.status !== "ok") {
			switch (first.failureKind) {
				case "missing_credentials":
					return unknown("signed_out");
				case "cli_unavailable":
					return unknown("cli_unavailable");
				case "rate_limited":
					return unknown("rate_limited");
				default:
					return unknown("unavailable");
			}
		}
		const account: DeviceAccountUsage = {
			providerId: "antigravity",
			antigravityStatus: "signed_in",
			accountFingerprint: identity.canShareIdentity ? identity.accountFingerprint : null,
			maskedEmail: identity.maskedEmail,
			planTier: null,
			sampledAtEpochMs: observation.sampledAtEpochMs,
			fiveHour: null,
			sevenDay: null,
		};
		if (!first) return [account];
		const labels = new Set<string>();
		return observation.pools.slice(0, groupLimit).map((pool, index) => ({
			...account,
			poolLabel: groupLabel(pool.poolLabel, index, labels),
			fiveHour: metric(pool.secondaryWindow, "session_5h"),
			sevenDay: metric(pool.topWindow, "weekly"),
		}));
	}

	// 后台轮询与主动读取共享脱敏投影，禁止用无法核对的本地身份跨次复用。
	function remember(identity: Identity, rows: DeviceAccountUsage[]) {
		const first = rows[0];
		if (
			!identity.canShareIdentity ||
			!first?.sampledAtEpochMs ||
			first.antigravityStatus !== "signed_in" ||
			first.accountFingerprint !== identity.accountFingerprint
		)
			return;
		if ((passive?.rows[0]?.sampledAtEpochMs ?? 0) > first.sampledAtEpochMs) return;
		passive = { fingerprint: identity.accountFingerprint, rows, expires: first.sampledAtEpochMs + 10 * 60_000 };
	}
	function observe(observation: SubscriptionQuotaRawAccountObservation) {
		try {
			const identity = resolveAntigravityAccountIdentity();
			remember(identity, project(identity, observation));
		} catch {
			passive = undefined;
		}
	}
	function startSample(identity: Identity, fingerprint: string) {
		// 前台可能先拿到「正在采样」。完成时单独核验身份和有效期，不能依赖下一次查询。
		const reading: Promise<DeviceAccountUsage[]> = sample(identity)
			.then((rows) => {
				const after = resolveAntigravityAccountIdentity();
				if (!cache || cache.reading !== reading) return unknown("unknown");
				if (
					after.canShareIdentity !== identity.canShareIdentity ||
					after.accountFingerprint !== identity.accountFingerprint
				) {
					cache = undefined;
					return unknown("unknown");
				}
				const completed = now();
				cache.expires =
					completed + (identity.canShareIdentity && rows[0]?.antigravityStatus === "signed_in" ? 30_000 : 3_000);
				for (const row of rows) {
					for (const window of [row.fiveHour, row.sevenDay]) {
						const reset = window?.resetsAtIso && Date.parse(window.resetsAtIso);
						if (reset && reset > completed) cache.expires = Math.min(cache.expires, reset);
					}
				}
				if (rows[0]?.antigravityStatus !== "signed_in") passive = undefined;
				remember(after, rows);
				cache.rows = rows;
				return rows;
			})
			.catch(() => {
				if (cache?.reading === reading) cache = undefined;
				return unknown("unavailable");
			});
		return { fingerprint, reading, expires: now() + 12_000 };
	}

	const read = async (sampleOnDemand = true): Promise<DeviceAccountUsage[]> => {
		let timer: NodeJS.Timeout | undefined;
		try {
			if (!sampleOnDemand && !cache && !passive) return unknown("unknown");
			const identity = resolveAntigravityAccountIdentity();
			if (
				passive &&
				(!identity.canShareIdentity ||
					passive.fingerprint !== identity.accountFingerprint ||
					passive.expires <= now())
			)
				passive = undefined;
			const fingerprint = `${String(identity.canShareIdentity)}:${identity.accountFingerprint}`;
			if (cache && (cache.fingerprint !== fingerprint || cache.expires <= now())) cache = undefined;
			if (!sampleOnDemand) {
				// 最新的失败状态优先。按窗口失效，过期短窗不遮住同组周窗。
				if (cache?.rows && cache.rows[0]?.antigravityStatus !== "signed_in") return cache.rows;
				const rows =
					passive && (passive.rows[0]?.sampledAtEpochMs ?? 0) >= (cache?.rows?.[0]?.sampledAtEpochMs ?? 0)
						? passive.rows
						: cache?.rows;
				if (!rows) return unknown(cache ? "sampling" : "unknown");
				const current = (w: DeviceAccountUsage["fiveHour"]) =>
					w?.resetsAtIso && Date.parse(w.resetsAtIso) <= now() ? null : w;
				return rows.map((row) => ({ ...row, fiveHour: current(row.fiveHour), sevenDay: current(row.sevenDay) }));
			}
			if (!cache) cache = startSample(identity, fingerprint);
			if (cache.rows) return cache.rows;
			// 慢采样继续在后台运行，不能耗尽对端 5 秒的整机读取预算。
			return await Promise.race([
				cache.reading,
				new Promise<DeviceAccountUsage[]>((resolve) => {
					timer = setTimeout(() => resolve(unknown("sampling")), 400);
				}),
			]);
		} catch {
			return unknown("unavailable");
		} finally {
			clearTimeout(timer);
		}
	};
	return Object.assign(read, { observe });
}
