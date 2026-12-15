import { describe, expect, it } from "vitest";
import { analyzeClaudeUsagePtyScreen } from "../../src/claude-account-usage-monitor/claude-usage-pty-screen-parser";

describe("analyzeClaudeUsagePtyScreen", () => {
	it("extracts fallback usage metrics from rendered /usage TUI lines", () => {
		const lines = [
			"Settings:  Status   Config   Usage",
			"",
			"Current session",
			"██████░░░░░░░░░░░░░░  12% used",
			"Resets 5pm (America/Los_Angeles)",
			"",
			"Current week (all models)",
			"████░░░░░░░░░░░░░░░░  27% used",
			"Resets Dec 20 at 12am (America/Los_Angeles)",
			"",
			"Current week (Sonnet only)",
			"██░░░░░░░░░░░░░░░░░░  9% used",
			"Resets Dec 20 at 12am",
			"",
			"Extra usage",
			"$4.20 / $50.00 spent",
		];

		const analysis = analyzeClaudeUsagePtyScreen(lines, {
			nowEpochMs: 1_797_180_000_000,
			accountInfo: {
				accountUuid: "acct-1",
				emailAddress: "dev@example.com",
				organizationName: "Org",
				planTier: "Max",
			},
		});

		expect(analysis.hasUsageDialogVisible).toBe(true);
		expect(analysis.hasRateLimitError).toBe(false);
		expect(analysis.hasAuthRequiredPrompt).toBe(false);
		expect(analysis.fallbackReading).not.toBeNull();
		expect(analysis.fallbackReading?.source).toBe("pty_screen_fallback");
		expect(analysis.fallbackReading?.fiveHour?.utilizationPercent).toBe(12);
		expect(analysis.fallbackReading?.fiveHour?.isPrecise).toBe(false);
		expect(analysis.fallbackReading?.sevenDay?.utilizationPercent).toBe(27);
		expect(analysis.fallbackReading?.scopedWeeklyLimits).toHaveLength(1);
		expect(analysis.fallbackReading?.scopedWeeklyLimits[0]?.scopeLabel).toBe("Sonnet only");
		expect(analysis.fallbackReading?.scopedWeeklyLimits[0]?.utilizationPercent).toBe(9);
		expect(analysis.fallbackReading?.extraUsageSpend?.usedAmountMinor).toBe(420);
	});

	it("detects workspace trust, auth-required, and 429 rate-limit prompts", () => {
		const trustDefaultYes = analyzeClaudeUsagePtyScreen([
			"Do you trust the files in this folder?",
			"❯ 1. Yes, I trust this folder",
		]);
		expect(trustDefaultYes.hasWorkspaceTrustPrompt).toBe(true);
		expect(trustDefaultYes.workspaceTrustNeedsDownArrow).toBe(false);
		expect(trustDefaultYes.isMainPromptReady).toBe(false);

		const trustDefaultNo = analyzeClaudeUsagePtyScreen([
			"Quick safety check: Is this a project you created or one you trust?",
			" ❯ No, exit",
			"   Yes, I trust this folder",
		]);
		expect(trustDefaultNo.hasWorkspaceTrustPrompt).toBe(true);
		expect(trustDefaultNo.workspaceTrustNeedsDownArrow).toBe(true);
		expect(trustDefaultNo.isMainPromptReady).toBe(false);

		const auth = analyzeClaudeUsagePtyScreen(["Not logged in. Please run /login to authenticate."]);
		expect(auth.hasAuthRequiredPrompt).toBe(true);

		const rateLimit = analyzeClaudeUsagePtyScreen([
			"Settings: Status Config Usage",
			"Failed to load usage data (HTTP 429 Too Many Requests). Try again later.",
		]);
		expect(rateLimit.hasRateLimitError).toBe(true);
	});

	it("does not misclassify $429 spend or version v2.1.429 as rate_limited, does not bleed percentages across sections, and omits non-ISO reset strings", () => {
		const analysis = analyzeClaudeUsagePtyScreen([
			"Claude Code v2.1.429",
			"Current session",
			"Resets 5pm (America/Los_Angeles)",
			"Current week (all models)",
			"27% used",
			"Extra usage",
			"$429.00 / $500.00 spent",
		]);
		expect(analysis.hasRateLimitError).toBe(false);
		expect(analysis.fallbackReading?.fiveHour).toBeNull();
		expect(analysis.fallbackReading?.sevenDay?.utilizationPercent).toBe(27);
		expect(analysis.fallbackReading?.sevenDay?.resetsAtIso).toBeNull();
		expect(analysis.fallbackReading?.extraUsageSpend?.usedAmountMinor).toBe(42_900);
	});
});
