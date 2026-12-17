import type { RuntimeClaudeAccountUsageMonitorSnapshot } from "../core/claude-account-usage-monitor-contract";
import type { PeerClaudeActivityRequest, PeerClaudeActivityResult } from "../core/device-account-usage-contract";
import { computeSubscriptionAccountFingerprint } from "../subscription-quota/quota-control-plane-storage";
import type { ClaudeAccountUsageProbe } from "./claude-account-usage-probe";
import type { LocalClaudeActivityDetector } from "./local-claude-activity-detector";

export function claudeAccountFingerprint(uuid: string | null | undefined) {
	return uuid?.trim() ? computeSubscriptionAccountFingerprint("claude", `acct:${uuid.trim()}`) : null;
}

// 不复用轮询检测器：其转录游标、CPU 差分和最近窗口均有状态。两端同时核对时也不互等轮询。
export function createPeerActivityVerifier(options: {
	snapshot: () => RuntimeClaudeAccountUsageMonitorSnapshot;
	probe: ClaudeAccountUsageProbe;
	detector: LocalClaudeActivityDetector;
	now: () => number;
}) {
	let identity: { uuid: string; since: number } | null = null;
	// 相同窗口合并，不同窗口串行，避免并发改写检测器的最近窗口。
	const pending = new Map<string, Promise<PeerClaudeActivityResult>>();
	let queue = Promise.resolve();
	const { snapshot, probe, detector, now } = options;
	const check = async (request: PeerClaudeActivityRequest): Promise<PeerClaudeActivityResult> => {
		const { windowStarts, windowEnd, accountFingerprint } = request;
		const unknown = windowStarts.map(() => "unknown" as const);
		const key = JSON.stringify(request);
		const existing = pending.get(key);
		if (existing) return existing;
		if (pending.size >= 8) return unknown;
		const current = identity;
		if (
			!current ||
			claudeAccountFingerprint(current.uuid) !== accountFingerprint ||
			!probe.verifyAccount ||
			windowEnd > now() + 5_000 ||
			now() - windowEnd > 2 * 60 * 60_000
		)
			return unknown;
		const valid = () => {
			const state = snapshot();
			return (
				current === identity &&
				(state.status === "healthy" || state.status === "rate_limited" || state.status === "probe_error") &&
				state.latestReading?.accountUuid === current.uuid &&
				now() - state.latestReading.fetchedAtEpochMs <= 2 * 60 * 60_000
			);
		};
		const start = Math.max(current.since, Math.min(...windowStarts));
		if (!valid() || start > windowEnd) return unknown;
		const verify = probe.verifyAccount;
		const signal = AbortSignal.timeout(8_000);
		const collect = async (): Promise<PeerClaudeActivityResult> => {
			if (signal.aborted || !valid()) return unknown;
			if (!(await verify(current.uuid, signal)) || !valid()) return unknown;
			const before = detector.getDiagnostics();
			await detector.collectLocalClaudeActivityEvidence({
				windowStartEpochMs: start,
				windowEndEpochMs: windowEnd,
				graceWindowMs: 0,
				probePid: probe.getProbePid(),
			});
			const last = detector.getLastLocalClaudeActivityAtEpochMs(windowEnd);
			const after = detector.getDiagnostics();
			if (signal.aborted || !valid() || !(await verify(current.uuid, signal)) || !valid()) return unknown;
			const incomplete =
				before.processInspectionErrorCount !== after.processInspectionErrorCount ||
				before.summaryListErrorCount !== after.summaryListErrorCount ||
				before.transcriptReadErrorCount !== after.transcriptReadErrorCount;
			return windowStarts.map((lower) =>
				last !== null && last >= Math.max(lower, start) && last <= windowEnd
					? "active"
					: incomplete || lower < current.since
						? "unknown"
						: "idle",
			);
		};
		const result = queue.then(collect).catch(() => unknown);
		pending.set(key, result);
		queue = result.then(() => {
			pending.delete(key);
		});
		return result;
	};
	return {
		check,
		observeIdentity(uuid: string | null, at: number) {
			if (!uuid) identity = null;
			else if (identity?.uuid !== uuid) identity = { uuid, since: at };
		},
	};
}
