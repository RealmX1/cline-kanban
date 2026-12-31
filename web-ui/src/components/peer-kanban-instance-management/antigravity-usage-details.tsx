import type { DeviceAccountUsage } from "@/runtime/types";

const statuses = {
	sampling: "正在采样",
	signed_in: "已登录",
	signed_out: "未登录",
	unknown: "登录状态未知",
	cli_unavailable: "未找到 agy",
	rate_limited: "采集限流",
	unavailable: "读取失败",
};

const borrowableLocalStatuses = new Set<NonNullable<DeviceAccountUsage["antigravityStatus"]>>([
	"unknown",
	"sampling",
	"signed_in",
]);

export interface DeviceUsageEntry {
	name: string;
	accounts: DeviceAccountUsage[];
}

export interface ResolvedDeviceAccountUsage {
	account: DeviceAccountUsage;
	sourceName?: string;
}

function hasActiveWindow(row: DeviceAccountUsage, now: number): boolean {
	for (const metric of [row.fiveHour, row.sevenDay]) {
		if (!metric) continue;
		const reset = Date.parse(metric.resetsAtIso ?? "");
		if (!Number.isFinite(reset) || reset > now) return true;
	}
	return false;
}

function hasPaceForecast(row: DeviceAccountUsage): boolean {
	return row.shortPace != null || row.weeklyPace != null;
}

function borrowAntigravityAccounts(
	deviceId: string,
	localAccounts: readonly DeviceAccountUsage[],
	devices: ReadonlyMap<string, DeviceUsageEntry>,
	now: number,
): ResolvedDeviceAccountUsage[] | null {
	// 跨设备单主选举下非主轮询设备可能无本地有效窗口。仅当自身所有行均无未过期有效窗口时，
	// 从本次授权清单的同号在线设备整套借读多模型组，绝不覆盖已有有效读数，也绝不跨设备拼凑单个窗口。
	const localRows = localAccounts.filter((account) => account.providerId === "antigravity");
	if (localRows.length === 0) return null;
	const fingerprint = localRows[0]?.accountFingerprint ?? null;
	if (!fingerprint) return null;
	if (
		localRows.some(
			(row) =>
				row.accountFingerprint !== fingerprint ||
				!borrowableLocalStatuses.has(row.antigravityStatus ?? "unknown") ||
				hasActiveWindow(row, now),
		)
	)
		return null;

	let localMaxSampledAt: number | null = null;
	for (const row of localRows) {
		if (row.sampledAtEpochMs != null) {
			localMaxSampledAt =
				localMaxSampledAt === null ? row.sampledAtEpochMs : Math.max(localMaxSampledAt, row.sampledAtEpochMs);
		}
	}

	let best: { name: string; sampledAtEpochMs: number; hasPace: boolean; rows: DeviceAccountUsage[] } | null = null;
	for (const [otherId, other] of devices) {
		if (otherId === deviceId) continue;
		const peerRows = other.accounts.filter(
			(row) =>
				row.providerId === "antigravity" &&
				row.accountFingerprint === fingerprint &&
				row.antigravityStatus === "signed_in" &&
				row.sampledAtEpochMs != null,
		);
		if (peerRows.length === 0 || !peerRows.some((row) => hasActiveWindow(row, now))) continue;
		let peerMaxSampledAt = -Infinity;
		for (const row of peerRows) {
			if (row.sampledAtEpochMs != null && row.sampledAtEpochMs > peerMaxSampledAt) {
				peerMaxSampledAt = row.sampledAtEpochMs;
			}
		}
		if (localMaxSampledAt !== null && peerMaxSampledAt <= localMaxSampledAt) continue;
		const peerHasPace = peerRows.some(hasPaceForecast);
		if (
			!best ||
			peerMaxSampledAt > best.sampledAtEpochMs ||
			(peerMaxSampledAt === best.sampledAtEpochMs && peerHasPace && !best.hasPace)
		) {
			best = { name: other.name, sampledAtEpochMs: peerMaxSampledAt, hasPace: peerHasPace, rows: peerRows };
		}
	}
	if (!best) return null;

	const localStatus = localRows[0]?.antigravityStatus ?? "unknown";
	const localMaskedEmail = localRows.find((row) => row.maskedEmail)?.maskedEmail ?? null;
	const localPlanTier = localRows.find((row) => row.planTier)?.planTier ?? null;
	return best.rows.map((peerRow) => ({
		account: {
			...peerRow,
			antigravityStatus: localStatus,
			accountFingerprint: fingerprint,
			maskedEmail: localMaskedEmail ?? peerRow.maskedEmail,
			planTier: localPlanTier ?? peerRow.planTier,
		},
		sourceName: best.name,
	}));
}

export function resolveDeviceUsageAccounts(
	deviceId: string,
	devices: ReadonlyMap<string, DeviceUsageEntry>,
	now = Date.now(),
): ResolvedDeviceAccountUsage[] {
	const device = devices.get(deviceId);
	if (!device) return [];
	const borrowed = borrowAntigravityAccounts(deviceId, device.accounts, devices, now);
	if (!borrowed) return device.accounts.map((account) => ({ account }));
	const resolved: ResolvedDeviceAccountUsage[] = [];
	let inserted = false;
	for (const account of device.accounts) {
		if (account.providerId !== "antigravity") {
			resolved.push({ account });
			continue;
		}
		if (!inserted) {
			inserted = true;
			resolved.push(...borrowed);
		}
	}
	return resolved;
}

export function AntigravityUsageDetails({ account, sourceName }: { account: DeviceAccountUsage; sourceName?: string }) {
	return (
		<>
			<span>{statuses[account.antigravityStatus ?? "unknown"]}</span>
			{sourceName && <span className="break-all">读数来自{sourceName}</span>}
		</>
	);
}
