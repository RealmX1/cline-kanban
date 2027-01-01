import { type DeviceAccountUsage, MAX_LOCAL_DEVICE_USAGE_ROWS } from "../core/device-account-usage-contract";
import {
	SUBSCRIPTION_QUOTA_PROVIDER_IDS,
	type SubscriptionQuotaRawAccountObservation,
	type SubscriptionQuotaWindowSnapshot,
} from "../core/subscription-quota-contract";
import {
	isAntigravityUsageUnsupportedLatched,
	type ProbeAntigravityQuotaOptions,
	probeAntigravityQuotaReadOnly,
	resolveAntigravityAccountIdentity,
} from "./probes/antigravity-quota-probe";

// 共享响应受行数上限约束，给其他供应商各保留至少一行。
const groupLimit = MAX_LOCAL_DEVICE_USAGE_ROWS - (SUBSCRIPTION_QUOTA_PROVIDER_IDS.length - 1);

type Status = NonNullable<DeviceAccountUsage["antigravityStatus"]>;
type Identity = ReturnType<typeof resolveAntigravityAccountIdentity>;

const PASSIVE_TTL_MS = 10 * 60_000;

function accountKey(identity: Identity) {
	// 已识别具体账号（canShareIdentity=true）以账号指纹为准，允许同号 OAuth token 续期；
	// 无法识别账号字段时指纹为固定主机兜底，须绑定 credentialRevision 以隔离不同匿名凭据切换。
	return identity.canShareIdentity
		? `shared:${identity.accountFingerprint}`
		: `unshared:${identity.accountFingerprint}:${identity.credentialRevision ?? ""}`;
}

function isFailureStatus(status: Status | undefined) {
	return (
		status === "signed_out" || status === "cli_unavailable" || status === "rate_limited" || status === "unavailable"
	);
}

function unknown(status: Status, identity?: Identity): DeviceAccountUsage[] {
	return [
		{
			providerId: "antigravity",
			antigravityStatus: status,
			accountFingerprint: identity?.canShareIdentity ? identity.accountFingerprint : null,
			maskedEmail: identity?.canShareIdentity ? identity.maskedEmail : null,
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
		| {
				fingerprint: string;
				credentialRevision: string | null;
				startedAt: number;
				expires: number;
				reading: Promise<DeviceAccountUsage[]>;
				rows?: DeviceAccountUsage[];
		  }
		| undefined;

	let passive: { fingerprint: string; rows: DeviceAccountUsage[]; expires: number } | undefined;
	// 记住对同一凭据修订证实的失败态（仅用于被动读抑制残留身份，不阻塞按需 3 秒重试）；
	// 凭据重登（credentialRevision 变化）、切号或成功采样后立即清除。
	let lastFailure:
		| {
				accountKey: string;
				credentialRevision: string | null;
				rows: DeviceAccountUsage[];
				expires: number;
				sampledAt: number;
		  }
		| undefined;

	function pruneStaleState(identity: Identity) {
		const currentTime = now();
		const key = accountKey(identity);
		if (
			passive &&
			(!identity.canShareIdentity ||
				passive.fingerprint !== identity.accountFingerprint ||
				passive.expires <= currentTime)
		)
			passive = undefined;
		if (
			lastFailure &&
			(lastFailure.accountKey !== key ||
				lastFailure.credentialRevision !== identity.credentialRevision ||
				lastFailure.expires <= currentTime)
		)
			lastFailure = undefined;
		if (
			cache &&
			(cache.fingerprint !== key ||
				cache.expires <= currentTime ||
				(cache.rows &&
					isFailureStatus(cache.rows[0]?.antigravityStatus) &&
					cache.credentialRevision !== identity.credentialRevision))
		)
			cache = undefined;
		return key;
	}

	function activeFailureFor(identity: Identity) {
		if (
			lastFailure &&
			lastFailure.accountKey === accountKey(identity) &&
			lastFailure.credentialRevision === identity.credentialRevision &&
			lastFailure.expires > now()
		) {
			return lastFailure;
		}
		return undefined;
	}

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

	// 后台轮询与主动读取共享脱敏投影，禁止用无法核对的本地身份或更早启动的旧结果跨次复用。
	function remember(identity: Identity, rows: DeviceAccountUsage[]): boolean {
		const first = rows[0];
		if (
			!identity.canShareIdentity ||
			!first?.sampledAtEpochMs ||
			first.antigravityStatus !== "signed_in" ||
			first.accountFingerprint !== identity.accountFingerprint
		)
			return false;
		const key = accountKey(identity);
		if (
			lastFailure &&
			lastFailure.accountKey === key &&
			lastFailure.credentialRevision === identity.credentialRevision &&
			lastFailure.expires > now() &&
			lastFailure.sampledAt > first.sampledAtEpochMs
		)
			return false;
		if ((passive?.rows[0]?.sampledAtEpochMs ?? -Infinity) > first.sampledAtEpochMs) return false;
		lastFailure = undefined;
		passive = {
			fingerprint: identity.accountFingerprint,
			rows,
			expires: first.sampledAtEpochMs + PASSIVE_TTL_MS,
		};
		return true;
	}
	function rememberFailure(identity: Identity, rows: DeviceAccountUsage[], sampledAt: number): boolean {
		const status = rows[0]?.antigravityStatus;
		if (!isFailureStatus(status)) return false;
		const key = accountKey(identity);
		if (
			passive &&
			passive.fingerprint === identity.accountFingerprint &&
			passive.expires > now() &&
			(passive.rows[0]?.sampledAtEpochMs ?? -Infinity) > sampledAt
		)
			return false;
		if (
			lastFailure &&
			lastFailure.accountKey === key &&
			lastFailure.credentialRevision === identity.credentialRevision &&
			lastFailure.expires > now() &&
			lastFailure.sampledAt > sampledAt
		)
			return false;
		passive = undefined;
		// 仅确定性持久故障（未登录、未找到 CLI、进程级熔断）在凭据未变且未采样成功前长期保持；
		// 临时超时/网络抖动/限流保留 10 分钟 TTL，避免一次瞬时失败永久阻断非主设备借读。
		const persistent =
			status === "signed_out" ||
			status === "cli_unavailable" ||
			(status === "unavailable" && isAntigravityUsageUnsupportedLatched());
		const expires = persistent ? Number.POSITIVE_INFINITY : sampledAt + PASSIVE_TTL_MS;
		lastFailure = {
			accountKey: key,
			credentialRevision: identity.credentialRevision,
			rows,
			expires,
			sampledAt,
		};
		// 后台或较新探测确认失败时，同步失效同一账号更早启动的前台缓存。
		if (cache && cache.fingerprint === key && cache.startedAt <= sampledAt) cache = undefined;
		return true;
	}
	function observe(observation: SubscriptionQuotaRawAccountObservation) {
		try {
			const identity = resolveAntigravityAccountIdentity();
			const key = pruneStaleState(identity);
			if (observation.accountFingerprint !== identity.accountFingerprint) return;
			const rows = project(identity, observation);
			if (rows[0]?.antigravityStatus === "signed_in") {
				const activeFailure = activeFailureFor(identity);
				if (activeFailure && activeFailure.sampledAt > observation.sampledAtEpochMs) return;
				if (
					cache?.rows &&
					cache.fingerprint === key &&
					cache.rows[0]?.antigravityStatus !== "signed_in" &&
					cache.startedAt <= observation.sampledAtEpochMs
				)
					cache = undefined;
				lastFailure = undefined;
				remember(identity, rows);
			} else {
				rememberFailure(identity, rows, observation.sampledAtEpochMs);
			}
		} catch {
			passive = undefined;
			lastFailure = undefined;
		}
	}
	function startSample(identity: Identity, fingerprint: string) {
		const startedAt = now();
		// 前台可能先拿到「正在采样」。完成时单独核验身份、启动时序和有效期，不能依赖下一次查询。
		const reading: Promise<DeviceAccountUsage[]> = sample(identity)
			.then((rows) => {
				const after = resolveAntigravityAccountIdentity();
				const afterKey = pruneStaleState(after);
				if (
					after.canShareIdentity !== identity.canShareIdentity ||
					after.accountFingerprint !== identity.accountFingerprint
				) {
					if (cache?.reading === reading) cache = undefined;
					return unknown("unknown");
				}
				const effectiveSampledAt = rows[0]?.sampledAtEpochMs ?? startedAt;
				if (rows[0]?.antigravityStatus === "signed_in") {
					const activeFailure = activeFailureFor(after);
					if (activeFailure && activeFailure.sampledAt > effectiveSampledAt) {
						if (cache?.reading === reading) cache = undefined;
						return activeFailure.rows;
					}
					if (
						passive &&
						passive.fingerprint === after.accountFingerprint &&
						passive.expires > now() &&
						(passive.rows[0]?.sampledAtEpochMs ?? -Infinity) > effectiveSampledAt
					) {
						const passiveSampledAt = passive.rows[0]?.sampledAtEpochMs ?? 0;
						const completed = now();
						if (cache?.reading === reading && passiveSampledAt + 30_000 > completed) {
							cache.expires = passiveSampledAt + 30_000;
							for (const row of passive.rows) {
								for (const window of [row.fiveHour, row.sevenDay]) {
									const reset = window?.resetsAtIso && Date.parse(window.resetsAtIso);
									if (reset && reset > completed) cache.expires = Math.min(cache.expires, reset);
								}
							}
							cache.rows = passive.rows;
						} else if (cache?.reading === reading) {
							cache = undefined;
						}
						return passive.rows;
					}
					if (!cache || cache.reading !== reading) return unknown("unknown");
					const completed = now();
					cache.expires = completed + (identity.canShareIdentity ? 30_000 : 3_000);
					for (const row of rows) {
						for (const window of [row.fiveHour, row.sevenDay]) {
							const reset = window?.resetsAtIso && Date.parse(window.resetsAtIso);
							if (reset && reset > completed) cache.expires = Math.min(cache.expires, reset);
						}
					}
					lastFailure = undefined;
					remember(after, rows);
					cache.rows = rows;
					return rows;
				}
				// 采样期间若同号已重新登录（credentialRevision 变化），丢弃旧凭据的失败，不绑到新凭据上。
				if (after.credentialRevision !== identity.credentialRevision) {
					if (cache?.reading === reading) cache = undefined;
					return unknown("unknown", after);
				}
				if (
					passive &&
					passive.fingerprint === after.accountFingerprint &&
					passive.expires > now() &&
					(passive.rows[0]?.sampledAtEpochMs ?? -Infinity) > startedAt
				) {
					if (cache?.reading === reading) cache = undefined;
					return passive.rows;
				}
				if (!cache || cache.reading !== reading) return unknown("unknown");
				const completed = now();
				const currentCache = cache;
				currentCache.expires = completed + 3_000;
				currentCache.credentialRevision = after.credentialRevision;
				rememberFailure(after, rows, startedAt);
				// rememberFailure 在启动时刻相等时可能清理 cache；若仍指向本次读取则写回短期失败缓存供 3 秒节流。
				if (cache === undefined) {
					cache = {
						fingerprint: afterKey,
						credentialRevision: after.credentialRevision,
						startedAt,
						expires: completed + 3_000,
						reading,
						rows,
					};
				} else if (cache === currentCache) {
					currentCache.rows = rows;
				}
				return rows;
			})
			.catch(() => {
				if (cache?.reading === reading) cache = undefined;
				const rows = unknown("unavailable");
				try {
					const after = resolveAntigravityAccountIdentity();
					pruneStaleState(after);
					if (
						after.canShareIdentity === identity.canShareIdentity &&
						after.accountFingerprint === identity.accountFingerprint &&
						after.credentialRevision === identity.credentialRevision
					) {
						if (
							passive &&
							passive.fingerprint === after.accountFingerprint &&
							passive.expires > now() &&
							(passive.rows[0]?.sampledAtEpochMs ?? -Infinity) > startedAt
						)
							return passive.rows;
						rememberFailure(after, rows, startedAt);
					}
				} catch {
					// 身份复核失败时不记录到特定账号。
				}
				return rows;
			});
		return {
			fingerprint,
			credentialRevision: identity.credentialRevision,
			startedAt,
			reading,
			expires: startedAt + 12_000,
		};
	}

	function identityStamp(): string {
		try {
			return accountKey(resolveAntigravityAccountIdentity());
		} catch {
			return "error";
		}
	}

	async function reconcileAfterWait(
		beforeStamp: string,
		initialRows: DeviceAccountUsage[],
	): Promise<DeviceAccountUsage[]> {
		const afterStamp = identityStamp();
		if (afterStamp !== beforeStamp) return read(false);
		try {
			const identity = resolveAntigravityAccountIdentity();
			const key = pruneStaleState(identity);
			const initialIsSampling = initialRows.some((row) => row.antigravityStatus === "sampling");
			if (initialIsSampling) {
				// 仅当本次按需采样的 cache.rows 真实就绪时才替换 sampling，
				// 绝不用重试前残留的旧 lastFailure、旧 passive 或缓存过期后的 unknown 覆盖正在进行的重试。
				if (cache && cache.fingerprint === key && cache.rows) return cache.rows;
				return initialRows;
			}
			const initialIsFailure = initialRows.some((row) => isFailureStatus(row.antigravityStatus));
			const activeFailure = activeFailureFor(identity);
			if (initialIsFailure) {
				// 等待慢对端期间若本机已完成更新的成功采样（清除失败并写入 cache/passive），同步返回成功读数。
				if (!activeFailure) {
					const latestSuccess =
						cache?.rows && cache.fingerprint === key && cache.rows[0]?.antigravityStatus === "signed_in"
							? cache.rows
							: passive && passive.fingerprint === identity.accountFingerprint
								? passive.rows
								: undefined;
					if (latestSuccess) return latestSuccess;
				}
				return initialRows;
			}
			const initialSampledAt = initialRows.reduce(
				(max, row) => (row.sampledAtEpochMs != null ? Math.max(max, row.sampledAtEpochMs) : max),
				-Infinity,
			);
			if (activeFailure && activeFailure.sampledAt > initialSampledAt) {
				return activeFailure.rows;
			}
			return initialRows;
		} catch {
			return initialRows;
		}
	}

	const read = async (sampleOnDemand = true): Promise<DeviceAccountUsage[]> => {
		let timer: NodeJS.Timeout | undefined;
		try {
			const identity = resolveAntigravityAccountIdentity();
			const fingerprint = pruneStaleState(identity);
			if (!sampleOnDemand) {
				// 最新的失败状态优先。按窗口失效，过期短窗不遮住同组周窗。
				if (cache?.rows && cache.rows[0]?.antigravityStatus !== "signed_in") return cache.rows;
				const rows =
					passive && (passive.rows[0]?.sampledAtEpochMs ?? 0) >= (cache?.rows?.[0]?.sampledAtEpochMs ?? 0)
						? passive.rows
						: cache?.rows;
				if (!rows) {
					const activeFailure = activeFailureFor(identity);
					if (cache) return unknown("sampling", activeFailure ? undefined : identity);
					if (activeFailure) return activeFailure.rows;
					return unknown("unknown", identity);
				}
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
					timer = setTimeout(() => {
						let currentIdentity: Identity | undefined;
						try {
							const after = resolveAntigravityAccountIdentity();
							pruneStaleState(after);
							if (
								!activeFailureFor(after) &&
								after.canShareIdentity === identity.canShareIdentity &&
								after.accountFingerprint === identity.accountFingerprint
							) {
								currentIdentity = identity;
							}
						} catch {
							// 核验失败时不附带本地身份。
						}
						resolve(unknown("sampling", currentIdentity));
					}, 400);
				}),
			]);
		} catch {
			return unknown("unavailable");
		} finally {
			clearTimeout(timer);
		}
	};
	return Object.assign(read, { observe, identityStamp, reconcileAfterWait });
}
