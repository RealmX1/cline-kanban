import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	parseClaudeConfigUsageCacheObject,
	readClaudeConfigUsageCache,
	resolveClaudeConfigJsonPath,
} from "../../src/claude-account-usage-monitor/claude-config-usage-cache-reader";

describe("claude-config-usage-cache-reader", () => {
	const tempDirectories: string[] = [];

	afterEach(async () => {
		for (const dir of tempDirectories.splice(0)) {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("respects CLAUDE_CONFIG_DIR override when resolving config json path", () => {
		expect(resolveClaudeConfigJsonPath({}, "/Users/tester")).toBe("/Users/tester/.claude.json");
		expect(resolveClaudeConfigJsonPath({ CLAUDE_CONFIG_DIR: "/tmp/custom-claude" }, "/Users/tester")).toBe(
			"/tmp/custom-claude/.claude.json",
		);
	});

	it("parses cachedUsageUtilization with 0.1% precision, scoped limits, breakdown, spend, and non-secret oauthAccount fields", () => {
		const parsed = parseClaudeConfigUsageCacheObject({
			oauthAccount: {
				accountUuid: "acct-uuid-123",
				emailAddress: "dev@example.com",
				organizationName: "Acme Corp",
				planDisplayName: "Max 20x",
			},
			cachedUsageUtilization: {
				fetchedAtMs: 1_797_180_000_000,
				accountUuid: "acct-uuid-123",
				utilization: {
					five_hour: {
						utilization: 6,
						utilization_precise: 6.4,
						resets_at: "2026-12-13T21:00:00.000Z",
					},
					seven_day: {
						utilization: 14,
						utilization_precise: 14.3,
						resets_at: "2026-12-20T00:00:00.000Z",
					},
					limits: [
						{
							kind: "weekly_scoped",
							id: "weekly_sonnet",
							percent: 8,
							percent_precise: 8.2,
							resets_at: "2026-12-20T00:00:00.000Z",
							scope: { model: { id: "sonnet", display_name: "Sonnet" } },
						},
					],
					seven_day_breakdown: {
						rows: [
							{ key: "claude_code", display_name: "Claude Code", percent_of_limit: 12.1, percent: 84.6 },
							{ key: "chat", display_name: "Chat", percent_of_limit: 2.2, percent: 15.4 },
						],
					},
					spend: {
						enabled: true,
						used: { amount_minor: 350, currency: "USD", exponent: 2 },
						percent: 17.5,
					},
				},
			},
		});

		expect(parsed.reading).not.toBeNull();
		expect(parsed.reading?.source).toBe("claude_json_cache");
		expect(parsed.reading?.accountUuid).toBe("acct-uuid-123");
		expect(parsed.reading?.emailAddress).toBe("dev@example.com");
		expect(parsed.reading?.planTier).toBe("Max 20x");
		expect(parsed.reading?.fiveHour).toEqual({
			utilizationPercent: 6.4,
			isPrecise: true,
			resetsAtIso: "2026-12-13T21:00:00.000Z",
		});
		expect(parsed.reading?.sevenDay?.utilizationPercent).toBe(14.3);
		expect(parsed.reading?.scopedWeeklyLimits).toEqual([
			{
				scopeKey: "weekly_sonnet",
				scopeLabel: "Sonnet",
				utilizationPercent: 8.2,
				isPrecise: true,
				resetsAtIso: "2026-12-20T00:00:00.000Z",
			},
		]);
		expect(parsed.reading?.sevenDayBreakdown).toHaveLength(2);
		expect(parsed.reading?.extraUsageSpend).toEqual({
			enabled: true,
			usedAmountMinor: 350,
			currency: "USD",
			exponent: 2,
			percent: 17.5,
		});
	});

	it("handles missing or malformed JSON gracefully without throwing", async () => {
		const tempDir = await mkdtemp(join(tmpdir(), "claude-config-reader-"));
		tempDirectories.push(tempDir);

		const missing = await readClaudeConfigUsageCache({
			configJsonPath: join(tempDir, "does-not-exist.json"),
			maxParseRetries: 1,
			retryDelayMs: 0,
		});
		expect(missing.exists).toBe(false);
		expect(missing.reading).toBeNull();
		expect(missing.readError).toBeNull();

		const brokenPath = join(tempDir, "broken.json");
		await writeFile(brokenPath, "{ invalid json", "utf8");
		const broken = await readClaudeConfigUsageCache({
			configJsonPath: brokenPath,
			maxParseRetries: 2,
			retryDelayMs: 0,
		});
		expect(broken.exists).toBe(true);
		expect(broken.reading).toBeNull();
		expect(broken.readError).toBeTruthy();
	});

	it("returns null reading when cachedUsageUtilization.accountUuid disagrees with current oauthAccount.accountUuid", () => {
		const mismatched = parseClaudeConfigUsageCacheObject({
			oauthAccount: {
				accountUuid: "new-acct-uuid",
				emailAddress: "new@example.com",
				organizationName: "New Org",
				planDisplayName: "Pro",
			},
			cachedUsageUtilization: {
				fetchedAtMs: 1_797_180_000_000,
				accountUuid: "old-acct-uuid",
				utilization: {
					five_hour: { utilization: 12, utilization_precise: 12.4, resets_at: "2026-12-13T21:00:00.000Z" },
				},
			},
		});
		expect(mismatched.accountInfo.accountUuid).toBe("new-acct-uuid");
		expect(mismatched.reading).toBeNull();
	});
});
