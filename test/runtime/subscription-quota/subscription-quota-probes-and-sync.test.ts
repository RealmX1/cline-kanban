import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionQuotaRawAccountObservation } from "../../../src/core/subscription-quota-contract";
import {
	buildQuotaTransitionIdempotencyKey,
	dispatchQuotaTransitionNotifications,
	getExternalQuotaNotificationAdapter,
	type QuotaAdvisoryTransitionEvent,
} from "../../../src/subscription-quota/external-quota-notification-dispatcher";
import {
	mergeSubscriptionQuotaAccountObservations,
	resolveActivePollerLeaderInstanceId,
} from "../../../src/subscription-quota/peer-subscription-quota-coordinator";
import {
	computeAntigravityAccountFingerprint,
	parseAntigravityUsageStdout,
	probeAntigravityQuotaReadOnly,
	resetAntigravityUsageUnsupportedLatchForTests,
	resolveAntigravityAccountIdentity,
} from "../../../src/subscription-quota/probes/antigravity-quota-probe";
import {
	mergeClaudeStatusLineIngest,
	parseClaudeOAuthUsagePayload,
	probeClaudeQuotaReadOnly,
	readClaudeOAuthAccessTokenReadOnly,
	readClaudeOAuthCredentialsWithKeychainFallbackReadOnly,
	resetClaudeCredentialCacheForTests,
	shouldSkipAutomatedClaudeOAuthPoll,
} from "../../../src/subscription-quota/probes/claude-quota-probe";
import {
	mapCodexResetCreditsList,
	parseCodexRolloutRateLimitsPayload,
	parseCodexRpcRateLimitsResponse,
	probeCodexQuotaViaAppServer,
	supplementCodexResetCreditsReadOnly,
} from "../../../src/subscription-quota/probes/codex-quota-probe";
import {
	parseKimiUsageResponse,
	probeKimiQuotaReadOnly,
} from "../../../src/subscription-quota/probes/kimi-quota-probe";
import { SubscriptionQuotaControlPlaneStorage } from "../../../src/subscription-quota/quota-control-plane-storage";
import { QuotaObserverCapabilityTokenManager } from "../../../src/subscription-quota/quota-observer-capability-token";
import { SubscriptionQuotaForecastService } from "../../../src/subscription-quota/subscription-quota-forecast-service";
import { createTempDir } from "../../utilities/temp-dir";

const NOW = 1_797_100_000_000;

afterEach(() => {
	resetAntigravityUsageUnsupportedLatchForTests();
	resetClaudeCredentialCacheForTests();
	vi.restoreAllMocks();
});

describe("subscription quota read-only provider probes (adapted from orca MIT)", () => {
	it("Codex: parses rollout & RPC windows + supplements missing ResetCredit expiries strictly read-only", async () => {
		const rolloutObs = parseCodexRolloutRateLimitsPayload({
			rateLimitsPayload: {
				plan_type: "pro",
				primary: { used_percent: 25, window_duration_mins: 300, resets_at: Math.floor((NOW + 7_200_000) / 1000) },
				secondary: {
					used_percent: 42,
					window_duration_mins: 10_080,
					resets_at: Math.floor((NOW + 144_000_000) / 1000),
				},
				credits: { has_credits: true, balance: 61607.18, unlimited: false },
			},
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "codex-fp-1",
		});
		expect(rolloutObs?.pools[0]?.topWindow?.kind).toBe("weekly");
		expect(rolloutObs?.pools[0]?.topWindow?.usedPercent).toBe(42);
		expect(rolloutObs?.pools[0]?.secondaryWindow?.kind).toBe("session_5h");
		expect(rolloutObs?.pools[0]?.secondaryWindow?.usedPercent).toBe(25);
		expect(rolloutObs?.pools[0]?.overflowBalance?.unit).toBe("credits");

		const rpcObs = parseCodexRpcRateLimitsResponse({
			rpcResult: {
				rateLimits: {
					planType: "pro",
					primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: NOW + 7_200_000 },
					secondary: { usedPercent: 45, windowDurationMins: 10_080, resetsAt: NOW + 144_000_000 },
				},
				rateLimitResetCredits: { availableCount: 2 },
			},
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "codex-fp-1",
		});
		expect(rpcObs?.pools[0]?.resetCredits).toHaveLength(2);
		expect(rpcObs?.pools[0]?.resetCredits[0]?.expiresAtEpochMs).toBeNull();

		const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			expect(String(url)).toContain("rate-limit-reset-credits");
			expect(init?.method).toBe("GET");
			return new Response(
				JSON.stringify({
					available_count: 2,
					credits: [
						{ status: "available", expires_at: "2026-12-13T06:37:24+08:00", granted_at: "2026-12-01T00:00:00Z" },
						{ status: "available", expires_at: "2026-12-26T14:09:21+08:00", granted_at: "2026-12-10T00:00:00Z" },
					],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;

		if (!rpcObs) {
			throw new Error("Expected rpcObs to be parsed");
		}
		const supplemented = await supplementCodexResetCreditsReadOnly({
			observation: rpcObs,
			accessToken: "test-token",
			accountIdHeader: "acc-1",
			fetchImpl: fetchMock,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(supplemented.pools[0]?.resetCredits[0]?.expiresAtEpochMs).toBe(Date.parse("2026-12-13T06:37:24+08:00"));
		expect(supplemented.pools[0]?.resetCredits[0]?.redeemableByHumanOnly).toBe(true);
	});

	it("Claude: parses fableWeekly pool, preserves fableWeekly & 429 Retry-After across statusline ingests, never refreshes tokens", async () => {
		const oauthObs = parseClaudeOAuthUsagePayload({
			payload: {
				five_hour: { utilization: 22, resets_at: "2026-12-14T08:00:00Z" },
				seven_day: { utilization: 40, resets_at: "2026-12-18T00:00:00Z" },
				limits: [
					{
						kind: "weekly_scoped",
						percent: 18,
						resets_at: "2026-12-18T00:00:00Z",
						scope: { model: { display_name: "Fable" } },
					},
				],
			},
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "claude-fp-1",
		});
		expect(oauthObs?.pools.map((p) => p.poolId)).toEqual(["default", "fable"]);
		expect(oauthObs?.pools[1]?.topWindow?.usedPercent).toBe(18);

		// Attach a 429 Retry-After and ingest a live statusline update: fable pool and retryAtEpochMs MUST survive!
		if (!oauthObs) {
			throw new Error("Expected oauthObs to be parsed");
		}
		const withRetry: SubscriptionQuotaRawAccountObservation = {
			...oauthObs,
			pools: oauthObs.pools.map((p) => (p.poolId === "default" ? { ...p, retryAtEpochMs: NOW + 600_000 } : p)),
		};
		const merged = mergeClaudeStatusLineIngest({
			ingest: { fiveHour: { usedPercentage: 28, resetsAtEpochMs: NOW + 9_000_000 } },
			previous: withRetry,
			samplingInstanceId: "m2-max",
			nowEpochMs: NOW + 10_000,
		});
		expect(merged?.pools.map((p) => p.poolId)).toEqual(["default", "fable"]);
		expect(merged?.pools[0]?.secondaryWindow?.usedPercent).toBe(28);
		expect(merged?.pools[0]?.topWindow?.usedPercent).toBe(40);
		expect(merged?.pools[0]?.retryAtEpochMs).toBe(NOW + 600_000);
		expect(shouldSkipAutomatedClaudeOAuthPoll(merged, NOW + 30_000)).toBe(true);

		// Read-only credential check when expired: never mutates .credentials.json
		const tmp = createTempDir("kanban-claude-creds-");
		try {
			const credsPath = join(tmp.path, ".credentials.json");
			const originalContent = JSON.stringify({
				claudeAiOauth: { accessToken: "expired-tok", expiresAt: NOW - 60_000 },
			});
			writeFileSync(credsPath, originalContent);
			const res = await probeClaudeQuotaReadOnly({
				configDir: tmp.path,
				samplingInstanceId: "m2-max",
				now: () => NOW,
			});
			expect(res.pools[0]?.failureKind).toBe("stale_token");
			expect(readFileSync(credsPath, "utf8")).toBe(originalContent);
		} finally {
			tmp.cleanup();
		}
	});

	it("Kimi: distinguishes monthly vs weekly top constraint and NEVER refreshes expired kimi-code.json", async () => {
		const monthlyObs = parseKimiUsageResponse({
			payload: {
				user: { membership: { level: "LEVEL_MAX" } },
				usage: { limit: "100", remaining: "60", resetTime: new Date(NOW + 20 * 24 * 3_600_000).toISOString() },
				limits: [
					{
						window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
						detail: {
							limit: "100",
							used: "15",
							remaining: "85",
							resetTime: new Date(NOW + 3 * 3_600_000).toISOString(),
						},
					},
				],
			},
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "kimi-fp-1",
		});
		expect(monthlyObs?.pools[0]?.topWindow?.kind).toBe("monthly");
		expect(monthlyObs?.pools[0]?.topWindow?.usedPercent).toBe(40);
		expect(monthlyObs?.pools[0]?.secondaryWindow?.kind).toBe("session_5h");
		expect(monthlyObs?.pools[0]?.secondaryWindow?.usedPercent).toBe(15);

		// Expired token must return delegated_refresh_required without touching credentials file!
		const tmp = createTempDir("kanban-kimi-creds-");
		try {
			const credDir = join(tmp.path, "credentials");
			mkdirSync(credDir, { recursive: true });
			const credFile = join(credDir, "kimi-code.json");
			const original = JSON.stringify({
				access_token: "expired-kimi",
				refresh_token: "do-not-rotate",
				expires_at: Math.floor((NOW - 120_000) / 1000),
			});
			writeFileSync(credFile, original);
			const fetchMock = vi.fn() as unknown as typeof fetch;
			const res = await probeKimiQuotaReadOnly({
				kimiHomePath: tmp.path,
				samplingInstanceId: "m2-max",
				fetchImpl: fetchMock,
				now: () => NOW,
			});
			expect(res.pools[0]?.failureKind).toBe("delegated_refresh_required");
			expect(fetchMock).not.toHaveBeenCalled();
			expect(readFileSync(credFile, "utf8")).toBe(original);
		} finally {
			tmp.cleanup();
		}
	});

	it("Antigravity (agy): parses multi-pool JSON, skips disabled buckets (#22511), and latches on billable model turns", async () => {
		const stdout = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit",
									window: "weekly",
									remaining_fraction: 0.72,
									reset_time: "2026-12-20T00:00:00Z",
								},
								{ id: "gemini-5h", name: "5h Limit", window: "5h", remaining_fraction: 1, disabled: true },
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit",
									window: "weekly",
									remaining_fraction: 0.5,
									reset_time: "2026-12-20T00:00:00Z",
								},
								{
									id: "3p-5h",
									name: "5h Limit",
									window: "5h",
									remaining_fraction: 0.8,
									reset_time: "2026-12-14T08:00:00Z",
								},
							],
						},
					],
				},
			},
		});
		const parsed = parseAntigravityUsageStdout({
			stdout,
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "agy-fp-1",
		});
		expect(parsed?.pools).toHaveLength(2);
		// Disabled gemini-5h bucket MUST be omitted!
		expect(parsed?.pools[0]?.poolId).toBe("gemini-models");
		expect(parsed?.pools[0]?.topWindow?.remainingPercent).toBeCloseTo(72, 1);
		expect(parsed?.pools[0]?.secondaryWindow).toBeNull();
		// Second pool has both weekly & 5h
		expect(parsed?.pools[1]?.poolId).toBe("claude-and-gpt-models");
		expect(parsed?.pools[1]?.secondaryWindow?.remainingPercent).toBeCloseTo(80, 1);

		// Billable model-turn latch prevents repeated quota spending
		const runner = vi.fn(async () => ({
			stdout: JSON.stringify({ type: "assistant", response: "Here is my reply to /usage" }),
			stderr: "",
		}));
		const first = await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "m2-max",
			runCommand: runner,
			now: () => NOW,
		});
		const second = await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "m2-max",
			runCommand: runner,
			now: () => NOW + 1_000,
		});
		expect(first.pools[0]?.status).toBe("unavailable");
		expect(second.pools[0]?.status).toBe("unavailable");
		expect(runner).toHaveBeenCalledTimes(1);
	});
});

describe("external webhook notification dispatcher & multi-device peer coordinator", () => {
	it("formats Discord/Slack/Generic payloads and enforces idempotency + cooldown", async () => {
		const detail = {
			gating: {
				slackRatioRho: 1.48,
				remainingSecondaryCombinedTopShare: 0.96,
				remainingTopShare: 0.65,
				kOn: 1.75,
				kOff: 1.95,
				minRemainingTopRatio: 0.05,
				alphaSec: 0.12,
				alphaSampleCount: 4,
				calibrationStatus: "calibrated" as const,
				triggerReasons: ["top_slower_than_secondary_cap" as const],
			},
			topWindow: {
				windowId: "codex-weekly",
				label: "Weekly Limit",
				kind: "weekly" as const,
				usedPercent: 35,
				remainingPercent: 65,
				windowMinutes: 10_080,
				resetsAtEpochMs: NOW + 40 * 3_600_000,
				resetDescription: null,
			},
			secondaryWindow: {
				windowId: "codex-5h",
				label: "5h Window",
				kind: "session_5h" as const,
				usedPercent: 30,
				remainingPercent: 70,
				windowMinutes: 300,
				resetsAtEpochMs: NOW + 2 * 3_600_000,
				resetDescription: null,
			},
			intermediateWindows: [],
			paces: {
				currentSessionTopPercentPerHour: 1.2,
				currentSessionSecondaryPercentPerHour: 10,
				sessionPaceConfidence: "normal" as const,
				rollingShortSecondaryPercentPerHour: 9,
				rollingLongTopPercentPerHour: 0.5,
			},
			forecasts: {
				expectedSecondaryUsagePercentAtReset: { bySessionPace: 50, byRollingPace: 48 },
				expectedTopUsagePercentAtResetByRollingPace: 55,
				expectedTopUnburnedWastePercentAtReset: 45,
				estimatedMsToSecondaryCapBySessionPace: 7 * 3_600_000,
				estimatedMsToSecondaryCapByRollingPace: 7.7 * 3_600_000,
			},
			resetCredits: [],
			overflowBalance: null,
			provenance: {
				sampledAtEpochMs: NOW,
				stalenessMs: 0,
				isStale: false,
				sourceKind: "active_rpc" as const,
				samplingInstanceId: "m2-max",
			},
		};
		const event: QuotaAdvisoryTransitionEvent = {
			idempotencyKey: buildQuotaTransitionIdempotencyKey({
				providerId: "codex",
				accountFingerprint: "fp-1",
				poolId: "default",
				currentState: "surfaced",
				detail,
			}),
			occurredAtEpochMs: NOW,
			providerId: "codex",
			accountFingerprint: "fp-1",
			poolId: "default",
			poolLabel: "Codex Subscription",
			previousState: "suppressed",
			currentState: "surfaced",
			detail,
			instanceDisplayName: "M2-Max MBP",
		};

		expect(getExternalQuotaNotificationAdapter("discord_webhook").formatPayload(event)).toHaveProperty("embeds");
		expect(getExternalQuotaNotificationAdapter("slack_webhook").formatPayload(event)).toHaveProperty("blocks");
		expect(getExternalQuotaNotificationAdapter("generic_webhook").formatPayload(event)).toHaveProperty("eventType");

		const fetchMock = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
		const channels = [
			{
				id: "ch-discord",
				name: "Ops Discord",
				kind: "discord_webhook" as const,
				enabled: true,
				webhookUrl: "https://discord.com/api/webhooks/123/secret",
				cooldownMs: 15 * 60_000,
				lastDeliveredAtEpochMs: null,
				lastError: null,
			},
		];

		const first = await dispatchQuotaTransitionNotifications({
			event,
			channels,
			deliveredIdempotencyKeys: {},
			nowEpochMs: NOW,
			fetchImpl: fetchMock,
		});
		expect(first.deliveredChannelIds).toEqual(["ch-discord"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Duplicate same transition is skipped by idempotency key
		const second = await dispatchQuotaTransitionNotifications({
			event,
			channels: first.updatedChannels,
			deliveredIdempotencyKeys: first.newIdempotencyKeys,
			nowEpochMs: NOW + 30 * 60_000,
			fetchImpl: fetchMock,
		});
		expect(second.skippedByIdempotencyChannelIds).toEqual(["ch-discord"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);

		// Distinct transition inside cooldown for same scope is skipped by cooldown
		const third = await dispatchQuotaTransitionNotifications({
			event: { ...event, idempotencyKey: `${event.idempotencyKey}-urgent`, currentState: "urgent" },
			channels: first.updatedChannels,
			deliveredIdempotencyKeys: first.newIdempotencyKeys,
			lastDeliveredAtByChannelScopeKey: first.updatedChannelScopeCooldowns,
			nowEpochMs: NOW + 5 * 60_000,
			fetchImpl: fetchMock,
		});
		expect(third.skippedByCooldownChannelIds).toEqual(["ch-discord"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("elects deterministic single poller leader across M2/M4/ws-a and merges windows monotonically", () => {
		const leader = resolveActivePollerLeaderInstanceId({
			localInstanceId: "m4-mm-inst",
			providerId: "codex",
			accountFingerprint: "shared-codex-fp",
			onlinePeers: [
				{
					instanceId: "1eii4h8coplm", // lexicographically smallest online instance
					lastSeenAtEpochMs: NOW - 30_000,
					knownCredentialFingerprints: [{ providerId: "codex", accountFingerprint: "shared-codex-fp" }],
				},
				{
					instanceId: "ws-a-inst",
					lastSeenAtEpochMs: NOW - 10_000,
					knownCredentialFingerprints: [{ providerId: "codex", accountFingerprint: "shared-codex-fp" }],
				},
			],
			nowEpochMs: NOW,
		});
		expect(leader).toEqual({ leaderInstanceId: "1eii4h8coplm", isLocalLeader: false });

		// Failover when leader lease expires (>5m)
		const failover = resolveActivePollerLeaderInstanceId({
			localInstanceId: "m4-mm-inst",
			providerId: "codex",
			accountFingerprint: "shared-codex-fp",
			onlinePeers: [
				{
					instanceId: "1eii4h8coplm",
					lastSeenAtEpochMs: NOW - 10 * 60_000, // stale > 5m
					knownCredentialFingerprints: [{ providerId: "codex", accountFingerprint: "shared-codex-fp" }],
				},
			],
			nowEpochMs: NOW,
		});
		expect(failover).toEqual({ leaderInstanceId: "m4-mm-inst", isLocalLeader: true });

		// Monotonic merge resists slight clock skew regression within same resetsAt
		const existing: SubscriptionQuotaRawAccountObservation = {
			providerId: "codex",
			accountFingerprint: "shared-codex-fp",
			planTierLabel: "pro",
			sampledAtEpochMs: NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "1eii4h8coplm",
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex",
					topWindow: {
						windowId: "w",
						label: "W",
						kind: "weekly",
						usedPercent: 45,
						remainingPercent: 55,
						windowMinutes: 10_080,
						resetsAtEpochMs: NOW + 100_000_000,
						resetDescription: null,
					},
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "ok",
					error: null,
					failureKind: null,
					retryAtEpochMs: null,
				},
			],
		};
		const existingPool = existing.pools[0];
		const existingTopWindow = existingPool?.topWindow;
		if (!existingPool || !existingTopWindow) {
			throw new Error("Expected existing pool and top window");
		}
		const slightlyLaggingPeer: SubscriptionQuotaRawAccountObservation = {
			...existing,
			sampledAtEpochMs: NOW + 2_000,
			sourceKind: "peer_replicated",
			samplingInstanceId: "ws-a-inst",
			pools: [
				{
					...existingPool,
					topWindow: { ...existingTopWindow, usedPercent: 43, remainingPercent: 57 },
				},
			],
		};
		const merged = mergeSubscriptionQuotaAccountObservations(existing, slightlyLaggingPeer);
		expect(merged.pools[0]?.topWindow?.usedPercent).toBe(45);
	});

	it("F07: Codex app-server probe handles premature child stdin close / EPIPE gracefully without crashing", async () => {
		// Mock codex binary using current node executable that prints initialize response and exits immediately
		const script = [
			"process.stdin.once('data', () => {",
			"  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }) + '\\n');",
			"  process.exit(0);",
			"});",
		].join("");
		const res = await probeCodexQuotaViaAppServer({
			codexBinary: process.execPath,
			codexArgs: ["-e", script],
			samplingInstanceId: "m2-max",
			initTimeoutMs: 2_000,
			rpcTimeoutMs: 2_000,
			now: () => NOW,
		});
		expect(res.pools[0]?.status).toBe("error");
		expect(res.pools[0]?.error).toBeTruthy();
	});

	it("F08 & F09: failure merge preserves old sampledAtEpochMs, omitted RPC credits trigger supplement, explicit 0 & removed pools clear old state", async () => {
		// 1. Omitted rateLimitResetCredits -> resetCreditsAuthoritativelyReported=false -> triggers read-only GET supplement
		const rpcOmitted = parseCodexRpcRateLimitsResponse({
			rpcResult: {
				rateLimits: {
					planType: "pro",
					primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: NOW + 7_200_000 },
					secondary: { usedPercent: 45, windowDurationMins: 10_080, resetsAt: NOW + 144_000_000 },
				},
			},
			sampledAtEpochMs: NOW,
			samplingInstanceId: "m2-max",
			accountFingerprint: "codex-fp-f09",
		});
		expect(rpcOmitted?.pools[0]?.resetCreditsAuthoritativelyReported).toBe(false);
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					available_count: 1,
					credits: [{ status: "available", expires_at: "2026-12-15T06:00:00Z" }],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}) as unknown as typeof fetch;
		if (!rpcOmitted) throw new Error("Expected rpcOmitted");
		const supplemented = await supplementCodexResetCreditsReadOnly({
			observation: rpcOmitted,
			accessToken: "tok",
			accountIdHeader: "acc",
			fetchImpl: fetchMock,
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(supplemented.pools[0]?.resetCredits).toHaveLength(1);
		expect(supplemented.pools[0]?.resetCreditsAuthoritativelyReported).toBe(true);

		// 2. Authoritative full snapshot with availableCount=0 clears previously stored credits & removed pools/windows
		const rpcZero = parseCodexRpcRateLimitsResponse({
			rpcResult: {
				rateLimits: {
					planType: "pro",
					secondary: { usedPercent: 46, windowDurationMins: 10_080, resetsAt: NOW + 144_000_000 },
				},
				rateLimitResetCredits: { availableCount: 0, credits: [] },
			},
			sampledAtEpochMs: NOW + 60_000,
			samplingInstanceId: "m2-max",
			accountFingerprint: "codex-fp-f09",
		});
		expect(rpcZero?.pools[0]?.resetCreditsAuthoritativelyReported).toBe(true);
		if (!rpcZero) throw new Error("Expected rpcZero");
		const firstSupplementedPool = supplemented.pools[0];
		if (!firstSupplementedPool) throw new Error("Expected supplemented pool");
		const withOldExtraPool: SubscriptionQuotaRawAccountObservation = {
			...supplemented,
			pools: [
				...supplemented.pools,
				{
					...firstSupplementedPool,
					poolId: "obsolete-pool",
					poolLabel: "Obsolete",
				},
			],
		};
		const afterFullAuthoritative = mergeSubscriptionQuotaAccountObservations(withOldExtraPool, rpcZero);
		expect(afterFullAuthoritative.pools.map((p) => p.poolId)).toEqual(["default"]);
		expect(afterFullAuthoritative.pools[0]?.resetCredits).toHaveLength(0);
		expect(afterFullAuthoritative.pools[0]?.secondaryWindow).toBeNull();

		// 3. Failure-only incoming observation MUST preserve existing sampledAtEpochMs (never mask staleness)
		const failedIncoming: SubscriptionQuotaRawAccountObservation = {
			providerId: "codex",
			accountFingerprint: "codex-fp-f09",
			planTierLabel: null,
			sampledAtEpochMs: NOW + 3 * 3_600_000,
			sourceKind: "active_rpc",
			samplingInstanceId: "m2-max",
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "unavailable",
					error: "network error",
					failureKind: "network",
					retryAtEpochMs: null,
				},
			],
		};
		const mergedFailure = mergeSubscriptionQuotaAccountObservations(afterFullAuthoritative, failedIncoming);
		expect(mergedFailure.sampledAtEpochMs).toBe(afterFullAuthoritative.sampledAtEpochMs);
	});

	it("F11 & F15: per-scope cooldown, urgent ResetCredit override, outbox retry on 503, follower suppression, and non-resurrecting channel deletion", async () => {
		const tmp = createTempDir("kanban-quota-f11-f15-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tmp.path);
			const savedA = storage.upsertNotificationChannel({
				name: "Discord A",
				kind: "discord_webhook",
				enabled: true,
				webhookUrl: "https://discord.com/api/webhooks/111/aaa",
				cooldownMs: 30 * 60_000,
			});
			const savedB = storage.upsertNotificationChannel({
				name: "Slack B",
				kind: "slack_webhook",
				enabled: true,
				webhookUrl: "https://hooks.slack.com/services/T1/B1/S1",
				cooldownMs: 30 * 60_000,
			});

			// Delete channel B concurrently while a status patch for both A and B returns -> B MUST NOT be resurrected!
			expect(storage.deleteNotificationChannel(savedB.id)).toBe(true);
			storage.applyNotificationChannelDeliveryStatusPatches([
				{
					id: savedA.id,
					expectedWebhookUrl: "https://discord.com/api/webhooks/111/aaa",
					lastDeliveredAtEpochMs: NOW,
					lastError: null,
				},
				{
					id: savedB.id,
					expectedWebhookUrl: "https://hooks.slack.com/services/T1/B1/S1",
					lastDeliveredAtEpochMs: NOW,
					lastError: "in-flight",
				},
			]);
			const surviving = storage.readNotificationChannels();
			expect(surviving.map((c) => c.id)).toEqual([savedA.id]);
			expect(surviving[0]?.lastDeliveredAtEpochMs).toBe(NOW);

			// Per-scope cooldown: Pool A cooldown does NOT block Pool B; urgent credit override bypasses cooldown!
			const okFetch = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
			const baseDetail = {
				gating: {
					slackRatioRho: 1.4,
					remainingSecondaryCombinedTopShare: 0.9,
					remainingTopShare: 0.65,
					kOn: 1.75,
					kOff: 1.95,
					minRemainingTopRatio: 0.05,
					alphaSec: 0.12,
					alphaSampleCount: 4,
					calibrationStatus: "calibrated" as const,
					triggerReasons: ["top_slower_than_secondary_cap" as const],
				},
				topWindow: {
					windowId: "w",
					label: "W",
					kind: "weekly" as const,
					usedPercent: 35,
					remainingPercent: 65,
					windowMinutes: 10_080,
					resetsAtEpochMs: NOW + 40 * 3_600_000,
					resetDescription: null,
				},
				secondaryWindow: null,
				intermediateWindows: [],
				paces: {
					currentSessionTopPercentPerHour: null,
					currentSessionSecondaryPercentPerHour: null,
					sessionPaceConfidence: "insufficient_window" as const,
					rollingShortSecondaryPercentPerHour: null,
					rollingLongTopPercentPerHour: null,
				},
				forecasts: {
					expectedSecondaryUsagePercentAtReset: { bySessionPace: null, byRollingPace: null },
					expectedTopUsagePercentAtResetByRollingPace: null,
					expectedTopUnburnedWastePercentAtReset: null,
					estimatedMsToSecondaryCapBySessionPace: null,
					estimatedMsToSecondaryCapByRollingPace: null,
				},
				resetCredits: [],
				overflowBalance: null,
				provenance: {
					sampledAtEpochMs: NOW,
					stalenessMs: 0,
					isStale: false,
					sourceKind: "active_rpc" as const,
					samplingInstanceId: "m2-max",
				},
			};
			const eventPoolA: QuotaAdvisoryTransitionEvent = {
				idempotencyKey: "k-pool-a",
				occurredAtEpochMs: NOW,
				providerId: "antigravity",
				accountFingerprint: "fp-agy",
				poolId: "gemini-models",
				poolLabel: "Gemini Models",
				previousState: "suppressed",
				currentState: "surfaced",
				detail: baseDetail,
				instanceDisplayName: "M2",
			};
			const rA = await dispatchQuotaTransitionNotifications({
				event: eventPoolA,
				channels: surviving,
				deliveredIdempotencyKeys: {},
				lastDeliveredAtByChannelScopeKey: {},
				nowEpochMs: NOW,
				fetchImpl: okFetch,
			});
			expect(rA.deliveredChannelIds).toEqual([savedA.id]);

			// Pool B 1 minute later (inside Pool A's 30m cooldown) MUST deliver!
			const rB = await dispatchQuotaTransitionNotifications({
				event: { ...eventPoolA, idempotencyKey: "k-pool-b", poolId: "claude-and-gpt-models" },
				channels: surviving,
				deliveredIdempotencyKeys: rA.newIdempotencyKeys,
				lastDeliveredAtByChannelScopeKey: rA.updatedChannelScopeCooldowns,
				nowEpochMs: NOW + 60_000,
				fetchImpl: okFetch,
			});
			expect(rB.deliveredChannelIds).toEqual([savedA.id]);

			// Urgent ResetCredit override on Pool A inside cooldown MUST bypass cooldown!
			const rUrgent = await dispatchQuotaTransitionNotifications({
				event: {
					...eventPoolA,
					idempotencyKey: "k-pool-a-credit-1h",
					currentState: "urgent_reset_credit",
					isUrgentCreditOverride: true,
				},
				channels: surviving,
				deliveredIdempotencyKeys: rB.newIdempotencyKeys,
				lastDeliveredAtByChannelScopeKey: rB.updatedChannelScopeCooldowns,
				nowEpochMs: NOW + 120_000,
				fetchImpl: okFetch,
			});
			expect(rUrgent.deliveredChannelIds).toEqual([savedA.id]);
			expect(okFetch).toHaveBeenCalledTimes(3);

			// Outbox retry on HTTP 503 via SubscriptionQuotaForecastService
			let webhookAttempt = 0;
			const flakyFetch = vi.fn(async () => {
				webhookAttempt += 1;
				return webhookAttempt === 1
					? new Response("overloaded", { status: 503 })
					: new Response(null, { status: 204 });
			}) as unknown as typeof fetch;
			const outboxTmp = createTempDir("kanban-quota-outbox-");
			try {
				const outboxStorage = new SubscriptionQuotaControlPlaneStorage(outboxTmp.path);
				outboxStorage.writeSettings({
					...outboxStorage.readSettings(),
					activationHoldMs: 0,
				});
				outboxStorage.upsertNotificationChannel({
					name: "Flaky Discord",
					kind: "discord_webhook",
					enabled: true,
					webhookUrl: "https://discord.com/api/webhooks/222/bbb",
					cooldownMs: 60_000,
				});
				let currentNow = NOW;
				const triggeringObs: SubscriptionQuotaRawAccountObservation = {
					providerId: "codex",
					accountFingerprint: "fp-outbox",
					planTierLabel: "pro",
					sampledAtEpochMs: NOW,
					sourceKind: "active_rpc",
					samplingInstanceId: "inst-leader",
					pools: [
						{
							poolId: "default",
							poolLabel: "Codex",
							topWindow: {
								windowId: "w",
								label: "Weekly",
								kind: "weekly",
								usedPercent: 35,
								remainingPercent: 65,
								windowMinutes: 10_080,
								resetsAtEpochMs: NOW + 40 * 3_600_000,
								resetDescription: null,
							},
							secondaryWindow: {
								windowId: "s",
								label: "5h",
								kind: "session_5h",
								usedPercent: 30,
								remainingPercent: 70,
								windowMinutes: 300,
								resetsAtEpochMs: NOW + 2 * 3_600_000,
								resetDescription: null,
							},
							intermediateWindows: [],
							resetCredits: [],
							overflowBalance: null,
							status: "ok",
							error: null,
							failureKind: null,
							retryAtEpochMs: null,
						},
					],
				};
				const svc = new SubscriptionQuotaForecastService({
					localInstanceId: "inst-leader",
					localInstanceDisplayName: "Leader Mac",
					storage: outboxStorage,
					fetchImpl: flakyFetch,
					now: () => currentNow,
					probes: {
						probeCodex: async () => ({ ...triggeringObs, sampledAtEpochMs: currentNow }),
						probeClaude: async () => ({
							providerId: "claude",
							accountFingerprint: "c",
							planTierLabel: null,
							sampledAtEpochMs: currentNow,
							sourceKind: "active_http",
							samplingInstanceId: "inst-leader",
							pools: [],
						}),
						probeKimi: async () => ({
							providerId: "kimi",
							accountFingerprint: "k",
							planTierLabel: null,
							sampledAtEpochMs: currentNow,
							sourceKind: "active_http",
							samplingInstanceId: "inst-leader",
							pools: [],
						}),
						probeAntigravity: async () => ({
							providerId: "antigravity",
							accountFingerprint: "a",
							planTierLabel: null,
							sampledAtEpochMs: currentNow,
							sourceKind: "active_cli",
							samplingInstanceId: "inst-leader",
							pools: [],
						}),
					},
				});
				// Poll 1 -> transitions to surfaced -> webhook returns 503 -> queued in outbox
				await svc.refreshNow({ forceBypassLeaderElection: true });
				await new Promise((r) => setTimeout(r, 25));
				expect(flakyFetch).toHaveBeenCalledTimes(1);
				expect(outboxStorage.readState().pendingNotificationOutbox.length).toBe(1);

				// Poll 2 -> retries outbox -> 204 -> outbox cleared!
				currentNow = NOW + 60_000;
				await svc.refreshNow({ forceBypassLeaderElection: true });
				await new Promise((r) => setTimeout(r, 25));
				expect(flakyFetch).toHaveBeenCalledTimes(2);
				expect(outboxStorage.readState().pendingNotificationOutbox.length).toBe(0);
			} finally {
				outboxTmp.cleanup();
			}
		} finally {
			tmp.cleanup();
		}
	});

	it("F12, F13, F16, F21 & F22: AGY fingerprint, leader valid-creds guard, stale rollout filter, port-scoped token, enabled=false short-circuit, Claude Keychain fallback", async () => {
		// F12: AGY fingerprint helper matches probe output & invalid local creds excluded from leader election
		const agyProbe = await probeAntigravityQuotaReadOnly({
			samplingInstanceId: "m2-max",
			runCommand: async () => ({
				stdout: JSON.stringify({
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly",
									window: "weekly",
									remaining_fraction: 0.8,
									reset_time: "2026-12-20T00:00:00Z",
								},
							],
						},
					],
				}),
				stderr: "",
			}),
			now: () => NOW,
		});
		expect(agyProbe.accountFingerprint).toBe(computeAntigravityAccountFingerprint());

		const leaderWithoutLocalCreds = resolveActivePollerLeaderInstanceId({
			localInstanceId: "0000-smallest-no-creds",
			localHasValidCredentials: false,
			providerId: "codex",
			accountFingerprint: "shared-fp",
			onlinePeers: [
				{
					instanceId: "zzzz-has-creds",
					lastSeenAtEpochMs: NOW - 10_000,
					knownCredentialFingerprints: [{ providerId: "codex", accountFingerprint: "shared-fp" }],
				},
			],
			nowEpochMs: NOW,
		});
		expect(leaderWithoutLocalCreds).toEqual({ leaderInstanceId: "zzzz-has-creds", isLocalLeader: false });

		// F16: Port-scoped capability token files do not clobber each other & revoke checks ownership
		const tokenTmp = createTempDir("kanban-quota-f16-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tokenTmp.path);
			const mgrA = new QuotaObserverCapabilityTokenManager(storage, 3484);
			const mgrB = new QuotaObserverCapabilityTokenManager(storage, 4173);
			const tokA = mgrA.initializeForRuntimeBoot();
			const tokB = mgrB.initializeForRuntimeBoot();
			expect(mgrA.getTokenFilePath()).not.toBe(mgrB.getTokenFilePath());
			expect(readFileSync(mgrA.getTokenFilePath(), "utf8").trim()).toBe(tokA);
			expect(readFileSync(mgrB.getTokenFilePath(), "utf8").trim()).toBe(tokB);
			// Overwrite file A with another instance's token -> mgrA.revokeAndRemoveFile MUST NOT delete it!
			writeFileSync(mgrA.getTokenFilePath(), "other-instance-token\n");
			mgrA.revokeAndRemoveFile();
			expect(existsSync(mgrA.getTokenFilePath())).toBe(true);
			// Clean revoke when content still matches mgrB
			mgrB.revokeAndRemoveFile();
			expect(existsSync(mgrB.getTokenFilePath())).toBe(false);
		} finally {
			tokenTmp.cleanup();
		}

		// F13 & F21: >30m rollout skipped; enabled=false suppresses passive ingests & gated forecast
		const svcTmp = createTempDir("kanban-quota-f13-f21-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(svcTmp.path);
			const svc = new SubscriptionQuotaForecastService({
				localInstanceId: "m2-max",
				localInstanceDisplayName: "M2",
				storage,
				now: () => NOW,
			});
			// Stale rollout (45m old > 30m limit) ignored
			svc.ingestPassiveCodexRolloutRateLimits({
				rateLimitsPayload: {
					plan_type: "pro",
					primary: {
						used_percent: 30,
						window_duration_mins: 300,
						resets_at: Math.floor((NOW + 7_200_000) / 1000),
					},
					secondary: {
						used_percent: 35,
						window_duration_mins: 10_080,
						resets_at: Math.floor((NOW + 40 * 3_600_000) / 1000),
					},
				},
				observedAtEpochMs: NOW - 45 * 60_000,
			});
			expect(svc.getDiagnosticsRawSnapshot().accounts).toHaveLength(0);

			// Fresh rollout (5m old) accepted
			svc.ingestPassiveCodexRolloutRateLimits({
				rateLimitsPayload: {
					plan_type: "pro",
					primary: {
						used_percent: 30,
						window_duration_mins: 300,
						resets_at: Math.floor((NOW + 7_200_000) / 1000),
					},
					secondary: {
						used_percent: 35,
						window_duration_mins: 10_080,
						resets_at: Math.floor((NOW + 40 * 3_600_000) / 1000),
					},
				},
				observedAtEpochMs: NOW - 5 * 60_000,
			});
			expect(svc.getDiagnosticsRawSnapshot().accounts).toHaveLength(1);

			// Disable monitoring -> gated forecast returns zero surfaced accounts & passive ingest is no-op
			svc.saveSettings({ ...svc.getSettings(), enabled: false });
			const gatedDisabled = svc.getGatedForecastSnapshot();
			expect(gatedDisabled.anySurfaced).toBe(false);
			expect(gatedDisabled.accounts).toHaveLength(0);
		} finally {
			svcTmp.cleanup();
		}

		// F22: Claude read-only macOS Keychain fallback when .credentials.json is absent
		const claudeTmp = createTempDir("kanban-claude-keychain-");
		try {
			const creds = await readClaudeOAuthCredentialsWithKeychainFallbackReadOnly({
				configDir: claudeTmp.path,
				readKeychainSecret: async (serviceName) => {
					expect(serviceName).toBe("Claude Code-credentials");
					return JSON.stringify({
						claudeAiOauth: {
							accessToken: "keychain-tok-123",
							accountUuid: "acct-uuid-shared-cross-device",
							expiresAt: NOW + 3_600_000,
						},
					});
				},
			});
			expect(creds.hasCredentials).toBe(true);
			expect(creds.accessToken).toBe("keychain-tok-123");
			expect(creds.credentialSource).toBe("macos_keychain");
			// R8: Subsequent sync read for the same configDir reuses the exact Keychain accountFingerprint!
			const syncCreds = readClaudeOAuthAccessTokenReadOnly(claudeTmp.path);
			expect(syncCreds.accountFingerprint).toBe(creds.accountFingerprint);
			expect(syncCreds.hasCredentials).toBe(true);

			// R15: Unreadable .credentials.json (directory -> EISDIR) MUST NOT throw!
			const badDirTmp = createTempDir("kanban-claude-eisdir-");
			try {
				mkdirSync(join(badDirTmp.path, ".credentials.json"), { recursive: true });
				const safeRead = readClaudeOAuthAccessTokenReadOnly(badDirTmp.path);
				expect(safeRead.hasCredentials).toBe(false);
			} finally {
				badDirTmp.cleanup();
			}
		} finally {
			claudeTmp.cleanup();
		}
	});

	it("R3, R4, R5, R6, R7 & R9: fixes concurrent outbox overwrite, multi-credit focus & order stability, credit merge preservation, disabled peer advertising, stale retry drop, and partial peer preservation", async () => {
		// R4: Swapping ResetCredit order produces identical deterministic creditIds & focusResetCreditId highlights 10m credit!
		const creditA = {
			status: "available",
			expires_at: new Date(NOW + 20 * 3_600_000).toISOString(),
			granted_at: "2026-12-01T00:00:00Z",
		};
		const creditB = {
			status: "available",
			expires_at: new Date(NOW + 10 * 60_000).toISOString(),
			granted_at: "2026-12-05T00:00:00Z",
		};
		const listAB = mapCodexResetCreditsList({ credits: [creditA, creditB] });
		const listBA = mapCodexResetCreditsList({ credits: [creditB, creditA] });
		expect(listAB.map((c) => c.creditId)).toEqual(listBA.map((c) => c.creditId));

		const focusEvent: QuotaAdvisoryTransitionEvent = {
			idempotencyKey: "r4-focus",
			occurredAtEpochMs: NOW,
			providerId: "codex",
			accountFingerprint: "fp-r4",
			poolId: "default",
			poolLabel: "Codex",
			previousState: "surfaced",
			currentState: "urgent_reset_credit",
			focusResetCreditId: "rc-10m",
			instanceDisplayName: "M2",
			detail: {
				gating: {
					slackRatioRho: 2.5,
					remainingSecondaryCombinedTopShare: 1.5,
					remainingTopShare: 0.6,
					kOn: 1.75,
					kOff: 1.95,
					minRemainingTopRatio: 0.05,
					alphaSec: 0.12,
					alphaSampleCount: 3,
					calibrationStatus: "calibrated",
					triggerReasons: ["reset_credit_expiring"],
				},
				topWindow: null,
				secondaryWindow: null,
				intermediateWindows: [],
				paces: {
					currentSessionTopPercentPerHour: null,
					currentSessionSecondaryPercentPerHour: null,
					sessionPaceConfidence: "insufficient_window",
					rollingShortSecondaryPercentPerHour: null,
					rollingLongTopPercentPerHour: null,
				},
				forecasts: {
					expectedSecondaryUsagePercentAtReset: { bySessionPace: null, byRollingPace: null },
					expectedTopUsagePercentAtResetByRollingPace: null,
					expectedTopUnburnedWastePercentAtReset: null,
					estimatedMsToSecondaryCapBySessionPace: null,
					estimatedMsToSecondaryCapByRollingPace: null,
				},
				resetCredits: [
					{
						creditId: "rc-20h",
						kind: "full_reset",
						scope: "both",
						status: "available",
						expiresAtEpochMs: NOW + 20 * 3_600_000,
						grantedAtEpochMs: null,
						remainingMs: 20 * 3_600_000,
						urgencyTier: "warn_24h",
						redeemableByHumanOnly: true,
					},
					{
						creditId: "rc-10m",
						kind: "full_reset",
						scope: "both",
						status: "available",
						expiresAtEpochMs: NOW + 10 * 60_000,
						grantedAtEpochMs: null,
						remainingMs: 10 * 60_000,
						urgencyTier: "critical_1h",
						redeemableByHumanOnly: true,
					},
				],
				overflowBalance: null,
				provenance: {
					sampledAtEpochMs: NOW,
					stalenessMs: 0,
					isStale: false,
					sourceKind: "active_rpc",
					samplingInstanceId: "m2",
				},
			},
		};
		const discordPayload = getExternalQuotaNotificationAdapter("discord_webhook").formatPayload(focusEvent, NOW);
		expect(JSON.stringify(discordPayload)).toContain("10m");
		expect(JSON.stringify(discordPayload)).toContain("critical_1h");

		// R5: Count-only RPC preserves existing known expiry; older peer snapshot NEVER resurrects spent credit!
		const knownExpiryObs: SubscriptionQuotaRawAccountObservation = {
			providerId: "codex",
			accountFingerprint: "fp-r5",
			planTierLabel: "pro",
			sampledAtEpochMs: NOW,
			sourceKind: "active_rpc",
			samplingInstanceId: "m2",
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [
						{
							creditId: "rc-known",
							kind: "full_reset",
							scope: "both",
							status: "available",
							expiresAtEpochMs: NOW + 4 * 3_600_000,
							grantedAtEpochMs: null,
							remainingMs: null,
							urgencyTier: "normal",
							redeemableByHumanOnly: true,
						},
					],
					resetCreditsAuthoritativelyReported: true,
					overflowBalance: null,
					status: "ok",
					error: null,
					failureKind: null,
					retryAtEpochMs: null,
				},
			],
		};
		const countOnlyRpc = parseCodexRpcRateLimitsResponse({
			rpcResult: {
				rateLimits: { secondary: { usedPercent: 40, windowDurationMins: 10_080, resetsAt: NOW + 50 * 3_600_000 } },
				rateLimitResetCredits: { availableCount: 1 },
			},
			sampledAtEpochMs: NOW + 60_000,
			samplingInstanceId: "m2",
			accountFingerprint: "fp-r5",
		});
		if (!countOnlyRpc) throw new Error("Expected countOnlyRpc");
		const preservedExpiry = mergeSubscriptionQuotaAccountObservations(knownExpiryObs, countOnlyRpc);
		expect(preservedExpiry.pools[0]?.resetCredits[0]?.expiresAtEpochMs).toBe(NOW + 4 * 3_600_000);

		const knownPool = knownExpiryObs.pools[0];
		if (!knownPool) throw new Error("Expected knownPool");
		const newerAuthoritativeZero: SubscriptionQuotaRawAccountObservation = {
			...knownExpiryObs,
			sampledAtEpochMs: NOW + 120_000,
			pools: [{ ...knownPool, resetCredits: [], resetCreditsAuthoritativelyReported: true }],
		};
		const olderPeerWithCredit: SubscriptionQuotaRawAccountObservation = {
			...knownExpiryObs,
			sampledAtEpochMs: NOW + 30_000,
			sourceKind: "peer_replicated",
			samplingInstanceId: "ws-a",
		};
		const mergedNoResurrect = mergeSubscriptionQuotaAccountObservations(newerAuthoritativeZero, olderPeerWithCredit);
		expect(mergedNoResurrect.pools[0]?.resetCredits).toHaveLength(0);

		// R9: Statusline partial merge preserves fable's original sampledAtEpochMs AND peer replication preserves fable pool!
		const claudeWithOldFable: SubscriptionQuotaRawAccountObservation = {
			providerId: "claude",
			accountFingerprint: "fp-claude-r9",
			planTierLabel: "max",
			sampledAtEpochMs: NOW - 3 * 3_600_000,
			sourceKind: "active_http",
			samplingInstanceId: "m2",
			pools: [
				{
					poolId: "default",
					poolLabel: "Claude",
					topWindow: {
						windowId: "w",
						label: "W",
						kind: "weekly",
						usedPercent: 30,
						remainingPercent: 70,
						windowMinutes: 10_080,
						resetsAtEpochMs: NOW + 40 * 3_600_000,
						resetDescription: null,
					},
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "ok",
					error: null,
					failureKind: null,
					retryAtEpochMs: null,
					sampledAtEpochMs: NOW - 3 * 3_600_000,
				},
				{
					poolId: "fable",
					poolLabel: "Claude Fable",
					topWindow: {
						windowId: "fw",
						label: "FW",
						kind: "weekly",
						usedPercent: 20,
						remainingPercent: 80,
						windowMinutes: 10_080,
						resetsAtEpochMs: NOW + 40 * 3_600_000,
						resetDescription: null,
					},
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "ok",
					error: null,
					failureKind: null,
					retryAtEpochMs: null,
					sampledAtEpochMs: NOW - 3 * 3_600_000,
				},
			],
		};
		const partialStatusline = mergeClaudeStatusLineIngest({
			ingest: { fiveHour: { usedPercentage: 25, resetsAtEpochMs: NOW + 3 * 3_600_000 } },
			previous: claudeWithOldFable,
			samplingInstanceId: "m2",
			nowEpochMs: NOW,
			accountFingerprintOverride: "fp-claude-r9",
		});
		expect(partialStatusline?.isPartialSnapshot).toBe(true);
		const fableAfterStatusline = partialStatusline?.pools.find((p) => p.poolId === "fable");
		expect(fableAfterStatusline?.sampledAtEpochMs).toBe(NOW - 3 * 3_600_000);

		const claudeDefaultPool = claudeWithOldFable.pools[0];
		if (!claudeDefaultPool) throw new Error("Expected claudeDefaultPool");
		const partialPeerOnlyDefault: SubscriptionQuotaRawAccountObservation = {
			providerId: "claude",
			accountFingerprint: "fp-claude-r9",
			planTierLabel: "max",
			sampledAtEpochMs: NOW + 1_000,
			sourceKind: "peer_replicated",
			samplingInstanceId: "ws-a",
			isPartialSnapshot: true,
			pools: [claudeDefaultPool],
		};
		const mergedPartialPeer = mergeSubscriptionQuotaAccountObservations(claudeWithOldFable, partialPeerOnlyDefault);
		expect(mergedPartialPeer.pools.map((p) => p.poolId).sort()).toEqual(["default", "fable"]);

		// R3 + R6 + R7: Concurrent outbox enqueue never dropped, disabled peer advertises [], stale retry dropped!
		const tmpR3 = createTempDir("kanban-quota-r3-r7-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tmpR3.path);
			storage.writeSettings({ ...storage.readSettings(), activationHoldMs: 0 });
			storage.upsertNotificationChannel({
				name: "Slow Discord",
				kind: "discord_webhook",
				enabled: true,
				webhookUrl: "https://discord.com/api/webhooks/333/ccc",
				cooldownMs: 60_000,
			});
			const releaseFirstFetchRef: { resolve: (() => void) | null } = { resolve: null };
			let callCount = 0;
			const slowFetch = vi.fn(async () => {
				callCount += 1;
				if (callCount === 1) {
					await new Promise<void>((resolve) => {
						releaseFirstFetchRef.resolve = resolve;
					});
				}
				return new Response(null, { status: 204 });
			}) as unknown as typeof fetch;

			const clock = NOW;
			const svc = new SubscriptionQuotaForecastService({
				localInstanceId: "inst-r3",
				localInstanceDisplayName: "R3 Mac",
				storage,
				fetchImpl: slowFetch,
				now: () => clock,
			});

			// Trigger event #1 via passive Codex rollout (urgent) -> starts slow fetch #1
			svc.ingestPassiveCodexRolloutRateLimits({
				rateLimitsPayload: {
					plan_type: "pro",
					primary: {
						used_percent: 30,
						window_duration_mins: 300,
						resets_at: Math.floor((NOW + 2 * 3_600_000) / 1000),
					},
					secondary: {
						used_percent: 35,
						window_duration_mins: 10_080,
						resets_at: Math.floor((NOW + 40 * 3_600_000) / 1000),
					},
				},
				observedAtEpochMs: NOW,
			});
			await new Promise((r) => setTimeout(r, 10));
			expect(callCount).toBe(1);

			// While fetch #1 is STILL IN FLIGHT, enqueue event #2 via Claude statusline!
			svc.ingestClaudeStatusLineRateLimits({
				configDir: join(tmpR3.path, "claude-r3"),
				fiveHour: { usedPercentage: 20, resetsAtEpochMs: NOW + 2 * 3_600_000 },
				sevenDay: { usedPercentage: 30, resetsAtEpochMs: NOW + 35 * 3_600_000 },
				sampledAtEpochMs: NOW,
			});

			// Now release fetch #1 and wait for chained flush -> BOTH #1 and #2 MUST be delivered!
			releaseFirstFetchRef.resolve?.();
			await svc.flushPendingNotificationsForTests();
			expect(slowFetch).toHaveBeenCalledTimes(2);
			expect(storage.readState().pendingNotificationOutbox).toHaveLength(0);

			// R6: Disabled node advertises zero credentials to peers
			svc.saveSettings({ ...svc.getSettings(), enabled: false });
			const disabledReply = svc.buildLocalPeerReplicationResponse();
			expect(disabledReply.knownCredentialFingerprints).toHaveLength(0);
			expect(disabledReply.observations).toHaveLength(0);
		} finally {
			tmpR3.cleanup();
		}

		// R7: Failed 503 outbox event retried 3h later (now stale > 2h) is DROPPED instead of sending stale alert!
		const tmpR7 = createTempDir("kanban-quota-r7-");
		try {
			const storage = new SubscriptionQuotaControlPlaneStorage(tmpR7.path);
			storage.writeSettings({ ...storage.readSettings(), activationHoldMs: 0 });
			storage.upsertNotificationChannel({
				name: "Retry Discord",
				kind: "discord_webhook",
				enabled: true,
				webhookUrl: "https://discord.com/api/webhooks/444/ddd",
				cooldownMs: 60_000,
			});
			const failThenOkFetch = vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;
			let clock = NOW;
			const svc = new SubscriptionQuotaForecastService({
				localInstanceId: "inst-r7",
				localInstanceDisplayName: "R7 Mac",
				storage,
				fetchImpl: failThenOkFetch,
				now: () => clock,
			});
			svc.ingestPassiveCodexRolloutRateLimits({
				rateLimitsPayload: {
					plan_type: "pro",
					primary: {
						used_percent: 30,
						window_duration_mins: 300,
						resets_at: Math.floor((NOW + 2 * 3_600_000) / 1000),
					},
					secondary: {
						used_percent: 35,
						window_duration_mins: 10_080,
						resets_at: Math.floor((NOW + 40 * 3_600_000) / 1000),
					},
				},
				observedAtEpochMs: NOW,
			});
			await svc.flushPendingNotificationsForTests();
			expect(failThenOkFetch).toHaveBeenCalledTimes(1);
			expect(storage.readState().pendingNotificationOutbox).toHaveLength(1);

			// Advance clock 3 hours (>2h stale cutoff) and retry -> event MUST be dropped without calling fetch again!
			clock = NOW + 3 * 3_600_000;
			await svc.flushPendingNotificationsForTests({ forceDispatchNow: true });
			expect(failThenOkFetch).toHaveBeenCalledTimes(1);
			expect(storage.readState().pendingNotificationOutbox).toHaveLength(0);
		} finally {
			tmpR7.cleanup();
		}

		// R14: Antigravity normalizes email vs accountEmail to same fingerprint and ignores empty .gemini/antigravity-cli dir
		const origHome = process.env.HOME;
		const tmpAgyEmpty = createTempDir("kanban-agy-empty-");
		const tmpAgyEmail = createTempDir("kanban-agy-email-");
		const tmpAgyAccountEmail = createTempDir("kanban-agy-acct-email-");
		try {
			mkdirSync(join(tmpAgyEmpty.path, ".gemini", "antigravity-cli"), { recursive: true });
			process.env.HOME = tmpAgyEmpty.path;
			const emptyId = resolveAntigravityAccountIdentity();
			expect(emptyId.hasLocalAccountFile).toBe(false);

			mkdirSync(join(tmpAgyEmail.path, ".gemini", "antigravity-cli"), { recursive: true });
			writeFileSync(
				join(tmpAgyEmail.path, ".gemini", "antigravity-cli", "auth.json"),
				JSON.stringify({ email: "Alice@Example.com" }),
			);
			process.env.HOME = tmpAgyEmail.path;
			const idFromEmail = resolveAntigravityAccountIdentity();

			mkdirSync(join(tmpAgyAccountEmail.path, ".gemini", "antigravity-cli"), { recursive: true });
			writeFileSync(
				join(tmpAgyAccountEmail.path, ".gemini", "antigravity-cli", "settings.json"),
				JSON.stringify({ accountEmail: "alice@example.com" }),
			);
			process.env.HOME = tmpAgyAccountEmail.path;
			const idFromAccountEmail = resolveAntigravityAccountIdentity();

			expect(idFromEmail.hasLocalAccountFile).toBe(true);
			expect(idFromEmail.accountFingerprint).toBe(idFromAccountEmail.accountFingerprint);
		} finally {
			if (origHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = origHome;
			}
			tmpAgyEmpty.cleanup();
			tmpAgyEmail.cleanup();
			tmpAgyAccountEmail.cleanup();
		}
	});

	it("disableAutomaticBackgroundPolling=true 跳过自动后台轮询定时器，但仍初始化能力令牌并允许显式 refreshNow", async () => {
		vi.useFakeTimers();
		const tmp = createTempDir("kanban-quota-disable-bg-poll-");
		// 隔离全部供应商本地凭据目录，确保显式 refreshNow 的账号发现不触碰宿主 HOME 或 macOS Keychain。
		vi.stubEnv("HOME", join(tmp.path, "isolated-home"));
		vi.stubEnv("CLAUDE_CONFIG_DIR", join(tmp.path, "isolated-claude"));
		vi.stubEnv("CODEX_HOME", join(tmp.path, "isolated-codex"));
		vi.stubEnv("KIMI_CODE_HOME", join(tmp.path, "isolated-kimi"));
		try {
			const probeCodex = vi.fn(async () => ({
				providerId: "codex" as const,
				accountFingerprint: "codex-bg-test",
				planTierLabel: "pro",
				sampledAtEpochMs: NOW,
				sourceKind: "active_rpc" as const,
				samplingInstanceId: "m2-max",
				pools: [],
			}));
			const probeClaude = vi.fn(async () => ({
				providerId: "claude" as const,
				accountFingerprint: "claude-bg-test",
				planTierLabel: "pro",
				sampledAtEpochMs: NOW,
				sourceKind: "active_http" as const,
				samplingInstanceId: "m2-max",
				pools: [],
			}));
			const probeKimi = vi.fn(async () => ({
				providerId: "kimi" as const,
				accountFingerprint: "kimi-bg-test",
				planTierLabel: null,
				sampledAtEpochMs: NOW,
				sourceKind: "active_http" as const,
				samplingInstanceId: "m2-max",
				pools: [],
			}));
			const probeAntigravity = vi.fn(async () => ({
				providerId: "antigravity" as const,
				accountFingerprint: "agy-bg-test",
				planTierLabel: null,
				sampledAtEpochMs: NOW,
				sourceKind: "active_cli" as const,
				samplingInstanceId: "m2-max",
				pools: [],
			}));
			const storage = new SubscriptionQuotaControlPlaneStorage(tmp.path);
			const svc = new SubscriptionQuotaForecastService({
				localInstanceId: "m2-max",
				localInstanceDisplayName: "M2",
				storage,
				probes: { probeCodex, probeClaude, probeKimi, probeAntigravity },
				initialPollDelayMs: 50,
				pollIntervalMs: 100,
				disableAutomaticBackgroundPolling: true,
				now: () => NOW,
			});
			svc.start();
			expect(existsSync(svc.getObserverTokenFilePath())).toBe(true);

			await vi.advanceTimersByTimeAsync(1_000);
			expect(probeCodex).not.toHaveBeenCalled();
			expect(probeClaude).not.toHaveBeenCalled();
			expect(probeKimi).not.toHaveBeenCalled();
			expect(probeAntigravity).not.toHaveBeenCalled();

			await svc.refreshNow({ forceBypassLeaderElection: true });
			expect(probeCodex).toHaveBeenCalledTimes(1);
			expect(probeAntigravity).toHaveBeenCalledTimes(1);

			await svc.stop();
			expect(existsSync(svc.getObserverTokenFilePath())).toBe(false);
		} finally {
			vi.unstubAllEnvs();
			vi.useRealTimers();
			tmp.cleanup();
		}
	});
});
