import type {
	ClaudeAccountUsageExtraSpend,
	ClaudeAccountUsageReading,
	ClaudeAccountUsageScopedWeeklyLimit,
	ClaudeAccountUsageWindowMetric,
} from "../core/claude-account-usage-monitor-contract";
import { hasClaudeWorkspaceTrustPrompt } from "../terminal/claude-workspace-trust";
import { normalizeTerminalText, stripAnsiAndControl } from "../terminal/terminal-output-normalization";
import type { ClaudeAccountDisplayInfo } from "./claude-config-usage-cache-reader";

export interface ClaudeUsagePtyScreenAnalysis {
	hasWorkspaceTrustPrompt: boolean;
	workspaceTrustNeedsDownArrow: boolean;
	hasAuthRequiredPrompt: boolean;
	hasRateLimitError: boolean;
	hasGenericLoadError: boolean;
	hasUsageDialogVisible: boolean;
	isLoadingUsage: boolean;
	isMainPromptReady: boolean;
	errorSnippet: string | null;
	fallbackReading: ClaudeAccountUsageReading | null;
}

const AUTH_REQUIRED_PATTERNS: readonly RegExp[] = [
	/\bnot\s+logged\s+in\b/iu,
	/please\s+run\s+\/login/iu,
	/\bselect\s+login\s+method\b/iu,
	/\blog\s+in\s+with\s+your\s+claude\b/iu,
	/\bsign\s+in\s+to\s+claude\b/iu,
	/\binvalid_grant\b/iu,
	/\boauth\s+token.*expired\b/iu,
	/\bauthentication\s+(?:required|failed|error)\b/iu,
	/\bwelcome\s+to\s+claude\s+code\b.*\blogin\b/iu,
];

// 刻意避免裸 /\b429\b/（会误伤版本号 v2.1.429 或金额 $429.00）以及泛化的网络错误文案。
const RATE_LIMIT_PATTERNS: readonly RegExp[] = [
	/(?:\b(?:http|status|error|code)\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b)/iu,
	/\btoo\s+many\s+requests\b/iu,
	/\brate\s*[- ]?limit(?:ed|\s+exceeded|\s+reached|\s+error)\b/iu,
	/\btry\s+again\s+later\b/iu,
	/\busage\s+(?:data\s+)?(?:is\s+)?temporarily\s+unavailable\b/iu,
];

const GENERIC_LOAD_ERROR_PATTERNS: readonly RegExp[] = [
	/\bfailed\s+to\s+load\s+usage\b/iu,
	/\berror\s+loading\s+usage\b/iu,
];

// 只匹配 Usage 标签页实际内容，不匹配 Status/Config/Usage 共用的顶部 Tab 栏文案。
const USAGE_DIALOG_CONTENT_PATTERNS: readonly RegExp[] = [
	/\bcurrent\s+session\b/iu,
	/\bcurrent\s+week\b/iu,
	/\bextra\s+usage\b/iu,
	/\bloading\s+usage\b/iu,
	/\bfetching\s+usage\b/iu,
];

const LOADING_USAGE_PATTERNS: readonly RegExp[] = [
	/\bloading\s+usage\b/iu,
	/\bfetching\s+usage\b/iu,
	/\bloading\s+data\b/iu,
];

export function isClaudeUsageLoading(text: string): boolean {
	return LOADING_USAGE_PATTERNS.some((pattern) => pattern.test(text));
}

// 不使用 "safe mode" 之类的横幅文案，防止在主输入框就绪前提前发送 /usage。
const MAIN_PROMPT_READY_PATTERNS: readonly RegExp[] = [
	/[❯>]\s*$/mu,
	/\?\s+for\s+shortcuts\b/iu,
	/\btry\s+"/iu,
	/\bbypass\s+permissions\b/iu,
];

const USAGE_SECTION_HEADER_PATTERN = /\b(?:current\s+session|current\s+week\s*\(|extra\s+usage)\b/iu;

function isIsoTimestampString(value: string): boolean {
	return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value.trim());
}

function extractPercentFromText(text: string): { percent: number; isPrecise: boolean } | null {
	const usedMatch = /(\d+(?:\.\d+)?)\s*%\s*used\b/iu.exec(text);
	if (usedMatch?.[1]) {
		const parsed = Number.parseFloat(usedMatch[1]);
		if (Number.isFinite(parsed)) {
			return {
				percent: Math.max(0, Math.min(100, Math.round(parsed * 10) / 10)),
				isPrecise: usedMatch[1].includes("."),
			};
		}
	}
	const leftMatch = /(\d+(?:\.\d+)?)\s*%\s*(?:left|remaining)\b/iu.exec(text);
	if (leftMatch?.[1]) {
		const parsed = Number.parseFloat(leftMatch[1]);
		if (Number.isFinite(parsed)) {
			const used = 100 - parsed;
			return {
				percent: Math.max(0, Math.min(100, Math.round(used * 10) / 10)),
				isPrecise: leftMatch[1].includes("."),
			};
		}
	}
	return null;
}

function extractIsoResetNearLine(lines: readonly string[], headerIndex: number): string | null {
	const endIndex = Math.min(lines.length, headerIndex + 4);
	for (let index = headerIndex + 1; index < endIndex; index += 1) {
		const line = lines[index] ?? "";
		if (USAGE_SECTION_HEADER_PATTERN.test(line)) {
			break;
		}
		const match = /\bresets\s+(.+)$/iu.exec(line);
		if (match?.[1]) {
			const candidate = match[1].trim();
			// 只保留可精确解析的 ISO 时间戳，避免人类倒计时文案触发虚假窗口重置。
			if (isIsoTimestampString(candidate)) {
				return candidate;
			}
		}
	}
	return null;
}

function extractWindowMetricNearLine(
	lines: readonly string[],
	headerIndex: number,
): ClaudeAccountUsageWindowMetric | null {
	const endIndex = Math.min(lines.length, headerIndex + 4);
	for (let index = headerIndex; index < endIndex; index += 1) {
		const line = lines[index] ?? "";
		if (index > headerIndex && USAGE_SECTION_HEADER_PATTERN.test(line)) {
			break;
		}
		const found = extractPercentFromText(line);
		if (found) {
			return {
				utilizationPercent: found.percent,
				isPrecise: found.isPrecise,
				resetsAtIso: extractIsoResetNearLine(lines, headerIndex),
			};
		}
	}
	return null;
}

function extractExtraUsageSpendNearLine(
	lines: readonly string[],
	headerIndex: number,
): ClaudeAccountUsageExtraSpend | null {
	const endIndex = Math.min(lines.length, headerIndex + 4);
	for (let index = headerIndex; index < endIndex; index += 1) {
		const line = lines[index] ?? "";
		if (index > headerIndex && USAGE_SECTION_HEADER_PATTERN.test(line)) {
			break;
		}
		if (/\bextra\s+usage\s+not\s+enabled\b/iu.test(line)) {
			return {
				enabled: false,
				usedAmountMinor: 0,
				currency: null,
				exponent: null,
				percent: null,
			};
		}
		const spendMatch = /\$([\d,]+(?:\.\d{1,2})?)\s*\/\s*\$([\d,]+(?:\.\d{1,2})?)\s*spent\b/iu.exec(line);
		if (spendMatch?.[1]) {
			const spentDollars = Number.parseFloat(spendMatch[1].replaceAll(",", ""));
			const limitDollars = Number.parseFloat((spendMatch[2] ?? "0").replaceAll(",", ""));
			if (Number.isFinite(spentDollars)) {
				const percent =
					Number.isFinite(limitDollars) && limitDollars > 0
						? Math.round((spentDollars / limitDollars) * 1000) / 10
						: null;
				return {
					enabled: true,
					usedAmountMinor: Math.max(0, Math.round(spentDollars * 100)),
					currency: "USD",
					exponent: 2,
					percent,
				};
			}
		}
	}
	return null;
}

function findFirstMatchingLine(lines: readonly string[], patterns: readonly RegExp[]): string | null {
	for (const line of lines) {
		if (patterns.some((pattern) => pattern.test(line))) {
			return line.trim();
		}
	}
	return null;
}

export function analyzeClaudeUsagePtyScreen(
	rawLines: readonly string[],
	options?: {
		nowEpochMs?: number;
		accountInfo?: ClaudeAccountDisplayInfo | null;
	},
): ClaudeUsagePtyScreenAnalysis {
	const cleanedLines = rawLines.map((line) => stripAnsiAndControl(line).trimEnd());
	const nonEmptyLines = cleanedLines.filter((line) => line.trim().length > 0);
	const joinedText = nonEmptyLines.join("\n");
	const normalizedText = normalizeTerminalText(joinedText);

	const hasWorkspaceTrustPrompt = hasClaudeWorkspaceTrustPrompt(joinedText);
	const workspaceTrustNeedsDownArrow =
		hasWorkspaceTrustPrompt && nonEmptyLines.some((line) => /[❯>]\s*(?:\d+\.\s*)?no,?\s*exit\b/iu.test(line));
	const authErrorLine = findFirstMatchingLine(nonEmptyLines, AUTH_REQUIRED_PATTERNS);
	const hasAuthRequiredPrompt = authErrorLine !== null || AUTH_REQUIRED_PATTERNS.some((p) => p.test(normalizedText));
	const rateLimitLine = findFirstMatchingLine(nonEmptyLines, RATE_LIMIT_PATTERNS);
	const hasRateLimitError = rateLimitLine !== null;
	const genericLoadErrorLine = findFirstMatchingLine(nonEmptyLines, GENERIC_LOAD_ERROR_PATTERNS);
	const hasGenericLoadError = !hasRateLimitError && genericLoadErrorLine !== null;
	const hasUsageDialogVisible = USAGE_DIALOG_CONTENT_PATTERNS.some((pattern) => pattern.test(joinedText));
	const isLoadingUsage = isClaudeUsageLoading(joinedText);
	const isMainPromptReady =
		!hasWorkspaceTrustPrompt &&
		!hasAuthRequiredPrompt &&
		!hasUsageDialogVisible &&
		MAIN_PROMPT_READY_PATTERNS.some((pattern) => pattern.test(joinedText));

	let fiveHour: ClaudeAccountUsageWindowMetric | null = null;
	let sevenDay: ClaudeAccountUsageWindowMetric | null = null;
	const scopedWeeklyLimits: ClaudeAccountUsageScopedWeeklyLimit[] = [];
	const seenScopedKeys = new Set<string>();
	let extraUsageSpend: ClaudeAccountUsageExtraSpend | null = null;

	if (hasUsageDialogVisible) {
		for (let index = 0; index < nonEmptyLines.length; index += 1) {
			const line = nonEmptyLines[index] ?? "";
			if (!fiveHour && /\bcurrent\s+session\b/iu.test(line)) {
				fiveHour = extractWindowMetricNearLine(nonEmptyLines, index);
				continue;
			}
			if (!sevenDay && /\bcurrent\s+week\s*\(\s*all\s+models\s*\)/iu.test(line)) {
				sevenDay = extractWindowMetricNearLine(nonEmptyLines, index);
				continue;
			}
			const scopedMatch = /\bcurrent\s+week\s*\(([^)]+)\)/iu.exec(line);
			if (scopedMatch?.[1]) {
				const scopeLabel = scopedMatch[1].trim();
				if (!/^all\s+models$/iu.test(scopeLabel) && scopeLabel.length > 0) {
					const metric = extractWindowMetricNearLine(nonEmptyLines, index);
					const scopeKey = scopeLabel.toLowerCase().replace(/[^a-z0-9]+/gu, "_");
					if (metric && !seenScopedKeys.has(scopeKey)) {
						seenScopedKeys.add(scopeKey);
						scopedWeeklyLimits.push({
							scopeKey,
							scopeLabel,
							utilizationPercent: metric.utilizationPercent,
							isPrecise: metric.isPrecise,
							resetsAtIso: metric.resetsAtIso,
						});
					}
				}
				continue;
			}
			if (!extraUsageSpend && /\bextra\s+usage\b/iu.test(line)) {
				extraUsageSpend = extractExtraUsageSpendNearLine(nonEmptyLines, index);
			}
		}
	}

	const hasAnyMetric =
		fiveHour !== null || sevenDay !== null || scopedWeeklyLimits.length > 0 || extraUsageSpend !== null;
	const accountInfo = options?.accountInfo ?? null;
	const fallbackReading: ClaudeAccountUsageReading | null = hasAnyMetric
		? {
				fetchedAtEpochMs: Math.trunc(options?.nowEpochMs ?? Date.now()),
				source: "pty_screen_fallback",
				accountUuid: accountInfo?.accountUuid ?? null,
				emailAddress: accountInfo?.emailAddress ?? null,
				organizationName: accountInfo?.organizationName ?? null,
				planTier: accountInfo?.planTier ?? null,
				fiveHour,
				sevenDay,
				scopedWeeklyLimits,
				sevenDayBreakdown: [],
				extraUsageSpend,
			}
		: null;

	return {
		hasWorkspaceTrustPrompt,
		workspaceTrustNeedsDownArrow,
		hasAuthRequiredPrompt,
		hasRateLimitError,
		hasGenericLoadError,
		hasUsageDialogVisible,
		isLoadingUsage,
		isMainPromptReady,
		errorSnippet: authErrorLine ?? rateLimitLine ?? genericLoadErrorLine ?? null,
		fallbackReading,
	};
}
