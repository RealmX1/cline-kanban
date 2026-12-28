import type { DeviceAccountUsage, DeviceUsageOverview } from "../core/device-account-usage-contract";
import { recentShortPace } from "./subscription-quota-math-engine";

type Sample = Parameters<typeof recentShortPace>[0][number];
type History = {
	points: Sample[];
	pace: DeviceAccountUsage["shortPace"];
	provider: DeviceAccountUsage["providerId"];
	fingerprint: string;
};

// 只使用这次授权读取的脱敏数据。按设备、授权、账号及窗口隔离，不从合并预测反查账号。
export function createDeviceUsagePaceReader(
	read: (sampleOnDemand: boolean) => Promise<DeviceUsageOverview>,
	now = Date.now,
) {
	let histories = new Map<string, Map<string, History>>();
	let generation = 0;
	let applied = 0;
	return async (sampleOnDemand: boolean) => {
		const request = ++generation;
		const overview = await read(sampleOnDemand);

		const time = now();
		const next = new Map<string, Map<string, History>>();
		function project(rows: DeviceAccountUsage[], peer?: DeviceUsageOverview["peers"][number]) {
			const device = JSON.stringify([peer?.instanceId, peer?.grantId]);
			const previous = histories.get(device);
			const active = new Map<string, History>();
			next.set(device, active);
			// 仅在临时失败期间保留同授权的历史，不返回失败设备的读数。
			const unavailable = peer?.status === "unreachable" || peer?.status === "peer_reported_error";
			const pending = new Set<string>();
			for (const r of rows) {
				if (
					r.providerId === "antigravity" &&
					(r.antigravityStatus === "sampling" || r.antigravityStatus === "rate_limited")
				)
					pending.add("antigravity");
				if (
					r.accountFingerprint &&
					(r.codex?.previousSample ||
						r.monitor?.status === "probe_error" ||
						r.monitor?.status === "rate_limited" ||
						r.monitor?.status === "starting_probe")
				)
					pending.add(`${r.providerId}:${r.accountFingerprint}`);
			}
			if (unavailable || pending.size > 0)
				for (const [key, h] of previous ?? []) {
					if (time - (h.points.at(-1)?.sampledAtEpochMs ?? 0) > 30 * 60_000) continue;
					if (unavailable || pending.has(h.provider) || pending.has(`${h.provider}:${h.fingerprint}`))
						active.set(key, h);
				}
			if (peer && peer.status !== "available") return [];
			const ambiguous = new Set<string>();
			const labels = new Set<string>();
			for (const row of rows) {
				if (row.providerId !== "antigravity" || !row.poolLabel) continue;
				const base = row.poolLabel.replace(/ \(\d+\)$/u, "").slice(0, 92);
				if (labels.has(base) || / \(\d+\)$/u.test(row.poolLabel)) ambiguous.add(base);
				labels.add(base);
			}
			function estimate(row: DeviceAccountUsage, week: boolean) {
				const stamp = row.sampledAtEpochMs;
				const metric = week ? row.sevenDay : row.fiveHour;
				const reset = Date.parse(metric?.resetsAtIso ?? "");
				const minutes = week ? 10080 : row.providerId === "codex" ? row.codex?.shortWindowMinutes : 300;
				if (
					!row.accountFingerprint ||
					!minutes ||
					!metric ||
					!Number.isFinite(reset) ||
					stamp == null ||
					stamp > time ||
					stamp >= reset ||
					reset <= time ||
					reset - stamp > minutes * 60000 + 300000 ||
					time - stamp > 1800000 ||
					row.codex?.previousSample ||
					(row.monitor && row.monitor.status !== "healthy") ||
					(row.providerId === "antigravity" &&
						(!row.poolLabel ||
							ambiguous.has(row.poolLabel.slice(0, 92)) ||
							row.antigravityStatus !== "signed_in" ||
							/^(模型组 \d+)| \(\d+\)$/u.test(row.poolLabel)))
				)
					return undefined;
				const key = JSON.stringify([row.providerId, row.accountFingerprint, row.poolLabel, minutes]);
				const history: History = {
					...(previous?.get(key) ?? {
						points: [],
						pace: undefined,
						provider: row.providerId,
						fingerprint: row.accountFingerprint,
					}),
				};
				const last = history.points.at(-1);
				if (last && stamp < last.sampledAtEpochMs) {
					active.set(key, history);
					return undefined;
				}
				if (
					!last ||
					stamp !== last.sampledAtEpochMs ||
					last.secondaryResetsAtEpochMs !== reset ||
					last.secondaryUsedPercent !== metric.utilizationPercent
				) {
					if (
						last &&
						(stamp === last.sampledAtEpochMs ||
							Math.abs((last.secondaryResetsAtEpochMs ?? 0) - reset) > 300000 ||
							metric.utilizationPercent < (last.secondaryUsedPercent ?? 0))
					)
						history.points = [];
					history.points = [
						...history.points,
						{
							sampledAtEpochMs: stamp,
							secondaryUsedPercent: metric.utilizationPercent,
							secondaryResetsAtEpochMs: reset,
						},
					];
					history.points = history.points.filter((p) => stamp - p.sampledAtEpochMs <= 90 * 60000).slice(-720);
					history.pace = recentShortPace(history.points, time);
				}
				active.set(key, history);
				return history.pace;
			}
			return rows.map((row) => {
				const shortPace = estimate(row, false);
				const weeklyPace = estimate(row, true);
				return { ...row, ...(shortPace && { shortPace }), ...(weeklyPace && { weeklyPace }) };
			});
		}
		const result = {
			local: project(overview.local),
			peers: overview.peers.map((peer) => ({
				...peer,
				accounts: project(peer.accounts, peer),
			})),
		};
		// 并发调用均获得各自的预测，迟到的旧请求不得覆盖最新授权和历史。
		if (request > applied) {
			applied = request;
			histories = next;
		} else {
			// 先发的主动采样可能带回更新的点，仅合入仍在授权且同周期的现有键。
			for (const [device, updates] of next) {
				const live = histories.get(device);
				if (!live) continue;
				for (const [key, update] of updates) {
					const latest = live.get(key)?.points.at(-1);
					const point = update.points.at(-1);
					if (
						latest &&
						point &&
						point.sampledAtEpochMs > latest.sampledAtEpochMs &&
						point.secondaryResetsAtEpochMs === latest.secondaryResetsAtEpochMs
					)
						live.set(key, update);
				}
			}
		}
		return result;
	};
}
