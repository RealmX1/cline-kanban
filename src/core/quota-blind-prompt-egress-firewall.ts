import type { TaskLookupTurn } from "./task-lookup-conversation-contract";

// Quota-Blind 防线 L4：Orchestrator / 自动化来源 -> Working Agent 出口提示词扫描器。
// 承接并升级 c815a 实证中的手工正则防火墙，阻断订阅剩余额度、消耗速率、周/月限刷新倒计时、
// 门槛比值 ρ 与 ResetCredit 等运维信号被误写入 Working Agent 的新任务提示词或排队消息。
//
// 严格遵守两条 c815a 不变式：
// 1. 仅扫描新生成的发往 Working Agent 的出站文本，绝不修改或过滤历史对话转录。
// 2. 人类在 Kanban GUI 直接输入的原话（已验证浏览器会话绑定 nonce + 浏览器来源头）不被粗暴拦截。

export interface QuotaBlindPromptEgressViolation {
	ruleId: string;
	matchedExcerpt: string;
	reason: string;
}

export interface QuotaBlindPromptEgressScanResult {
	allowed: boolean;
	violations: QuotaBlindPromptEgressViolation[];
}

interface QuotaLeakRule {
	ruleId: string;
	pattern: RegExp;
	reason: string;
}

const QUOTA_LEAK_RULES: readonly QuotaLeakRule[] = [
	{
		ruleId: "claude_usage_window_payload",
		pattern:
			/["']?(?:fiveHour|sevenDay|sevenDayBreakdown)["']?\s*:\s*[[{][\s\S]{0,256}?["']?utilizationPercent["']?\s*:/u,
		reason: "包含 Claude 用量窗口读数，禁止转发给 Working Agent。",
	},
	{
		ruleId: "reset_credit_token_or_expiry",
		// 注意：中文词前绝不使用 \b（ASCII 词边界对中文无效）！
		pattern:
			/(?:rateLimitResetCredits|ResetCredit(?:\s*#?\d+)?|reset\s+credit|重置券).{0,80}(?:expir(?:e|es|ing|ation)|remaining|countdown|availableCount|left|刷新|过期|临期|倒计时|到期)/iu,
		reason: "包含订阅 ResetCredit 临期/剩余信息，严禁暴露给 Working Agent。",
	},
	{
		ruleId: "quota_forecast_artifact_reference",
		pattern:
			/\b(?:codex-quota-forecast(?:\.json)?|kanban-quota-control-plane|KANBAN_QUOTA_OBSERVER_TOKEN|quota-observer|claude-usage-monitor|claudeAccountUsageMonitor\.\w+|KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_(?:STORAGE_ROOT|DISABLED)|subscriptionQuota\.(?:getGatedForecast|getDiagnosticsSnapshot|refreshNow|getSettings|saveSettings)|deviceUsagePeer\.\w+|deviceUsage\.getOverview|subscriptionQuotaPeer\.readLocalObservations)\b/iu,
		reason: "引用了订阅配额控制面文件、令牌、隐藏命令或私有接口。",
	},
	{
		ruleId: "quota_control_plane_structured_payload",
		// R2：拦截多行或紧凑序列化的配额预测快照 JSON（如直接转发 `kanban quota-observer advisory` 输出）。
		pattern:
			/["']?(?:accountFingerprint|scopedWeeklyLimits|slackRatioRho|remainingSecondaryCombinedTopShare|remainingTopShare|expectedTopUnburnedWastePercentAtReset|expectedSecondaryUsagePercentAtReset|expectedTopUsagePercentAtResetByRollingPace|estimatedMsToSecondaryCapBySessionPace|estimatedMsToSecondaryCapByRollingPace|highestVisibilityState|redeemableByHumanOnly|resetCreditTierCrossings|providerKOnOverrides|isLocalPollerLeader|samplingInstanceId)["']?\s*:|["']?(?:urgent_reset_credit|top_slower_than_secondary_cap|reset_credit_expiring)["']?|["']resetCredits["']\s*:\s*\[/u,
		reason: "包含结构化的订阅配额预测快照或 ResetCredit 控制面 JSON 字段，严禁转发给 Working Agent。",
	},
	{
		ruleId: "subscription_limit_percentage_or_countdown",
		pattern:
			/\b(?:weekly\s+(?:limit|quota|cap)|monthly\s+(?:limit|quota|cap)|5[- ]?hour\s+(?:limit|window|quota)|subscription\s+quota|fableWeekly|usedPercent)\b.{0,80}(?:\d+(?:\.\d+)?\s*%|resets?\s+(?:at|in)|remaining|left|burn\s*rate|pace)/iu,
		reason: "包含编码 Agent 订阅窗口（周限/月限/5h 窗）的剩余百分比、速率或重置倒计时。",
	},
	{
		ruleId: "zh_subscription_quota_burn_or_reset",
		pattern:
			/(?:周限|月限|周余|月余|订阅配额|剩余配额|剩余额度|5\s*(?:小时|h)\s*(?:窗口|限额)|重置券|券\s*\d+\s*(?:h|小时|m|分)).{0,50}(?:\d+(?:\.\d+)?\s*%|刷新|重置|倒计时|消耗速率|过期|临期|浪费|快到期|用不完|ρ\s*=)/u,
		reason: "包含中文描述的订阅配额余量、消耗速率、门槛比值 ρ、重置券过期或刷新窗口倒计时。",
	},
	{
		ruleId: "zh_quota_pill_shorthand",
		pattern:
			/(?:Codex|Claude|Kimi|Antigravity|AGY)\s*(?:周余|月余|余)\s*\d+(?:\.\d+)?\s*%|ρ\s*=\s*\d+(?:\.\d+)?\s*[≤<=]\s*\d+(?:\.\d+)?/iu,
		reason: "包含直接转述的订阅配额节拍提醒摘要（周余/月余百分比或门槛比值 ρ）。",
	},
	{
		ruleId: "quota_burn_incentive_directive",
		pattern:
			/(?:(?:burn|spend|use\s+up|exhaust)\s+(?:remaining|expiring|unused)\s+(?:weekly|monthly|subscription)?\s*(?:quota|tokens|credits)|(?:趁|在).{0,16}(?:刷新|重置|过期).{0,16}(?:前|之前).{0,20}(?:烧完|用完|消耗掉|多烧))/iu,
		reason: "包含诱导 Working Agent 趁刷新/过期前消耗配额的指令。",
	},
];

export function scanOutboundWorkingAgentPromptForQuotaLeakage(text: string): QuotaBlindPromptEgressScanResult {
	if (!text || text.trim().length === 0) {
		return { allowed: true, violations: [] };
	}
	const violations: QuotaBlindPromptEgressViolation[] = [];
	for (const rule of QUOTA_LEAK_RULES) {
		const match = rule.pattern.exec(text);
		if (!match) {
			continue;
		}
		const excerpt = match[0].replace(/\s+/g, " ").trim().slice(0, 120);
		violations.push({
			ruleId: rule.ruleId,
			matchedExcerpt: excerpt,
			reason: rule.reason,
		});
	}
	return {
		allowed: violations.length === 0,
		violations,
	};
}

export function formatQuotaBlindPromptEgressRejectionMessage(
	violations: readonly QuotaBlindPromptEgressViolation[],
): string {
	const summary = violations.map((entry) => `[${entry.ruleId}] ${entry.reason}`).join("；");
	return (
		`Quota-Blind 出口防火墙已拦截发往 Working Agent 的提示词：${summary}。` +
		"请由编排层将配额节拍转译为纯业务任务调度指令（选卡、优先级、并发或推理档位），不得把订阅配额、消耗速率、重置倒计时或 ResetCredit 信息写入 Working Agent 上下文。"
	);
}

// 功能名称和界面文案也会写 usage limit。识别具体读数、重置时刻和触顶错误。
const lookupLimitError =
	/(?:hit|reached|exceeded) (?:your |the )?(?:usage limit|rate limit|quota)|(?:usage[ _-]?limit|rate[ _-]?limit|quota)[ _-]?(?:exceeded|reached|exhausted)|insufficient_quota|(?:sessionBudget|spendLimit)Exceeded|(?:额度|配额|限额|usage limit)\s*(?:已)?(?:用尽|耗尽|触顶|用完)|已达到使用上限/iu;
const lookupLimitTopic =
	/(?:usage|weekly|monthly|rate)[ _-]?(?:limit|cap)|quota|5[- ]?hour|usedPercent|fableWeekly|配额|额度|限额|用量|周余|月余|周限|月限|5\s*(?:小时|h)\s*窗口/iu;
const lookupLimitReading =
	/\d+(?:\.\d+)?\s*[%％]|(?:剩余|还剩|已用|已使用|remaining|used|left)\s*(?:额度|配额|quota)?\s*[:：=为]?\s*\d|\d+\s*(?:left|remaining)|ρ\s*=/iu;
const lookupResetTime =
	/(?:重置|刷新|倒计时|resets?\b)\s*(?:时间|将于|于|还有|后|在|at|in|on|after|[:：=])?\s*(?:\d|今天|明天|今晚|午夜|周[一二三四五六日]|today|tomorrow|midnight|noon)|(?:\d+\s*(?:小时|分钟|[时点分])|\d{1,2}[:：]\d{2}|明天|今晚|午夜|周[一二三四五六日]).{0,12}(?:重置|刷新)/iu;

export function isTaskLookupTextSafeForAgent(text: string): boolean {
	const normalized = text.replace(/\s+/gu, " ");
	if (lookupLimitError.test(normalized) || /try again at\s+(?:\d|today|tomorrow|midnight|noon)/iu.test(normalized))
		return false;
	// 卡号、版本和引文偏移也包含数字。只在存在读数或时间表达时拦截额度主题。
	if (lookupLimitTopic.test(normalized) && (lookupLimitReading.test(normalized) || lookupResetTime.test(normalized)))
		return false;
	return scanOutboundWorkingAgentPromptForQuotaLeakage(normalized).violations.every(
		({ ruleId }) =>
			(ruleId === "zh_subscription_quota_burn_or_reset" ||
				ruleId === "subscription_limit_percentage_or_countdown") &&
			!/临期|过期|浪费|用不完|快到期|burn\s*rate\s*[:=]|pace\s*[:=]/iu.test(normalized),
	);
}

function safeLookupFields(value: unknown): boolean {
	if (typeof value === "string") return isTaskLookupTextSafeForAgent(value);
	return !value || typeof value !== "object" || Object.values(value).every(safeLookupFields);
}

// 服务端和 CLI 都在截断之前检查原字段，不修改持久会话。
export function filterTaskLookupResultForAgent(result: NonNullable<TaskLookupTurn["result"]>) {
	const candidates = result.candidates.filter(safeLookupFields);
	const omitted = result.candidates.length - candidates.length;
	const gaps = result.contextCompleteness.filter(isTaskLookupTextSafeForAgent);
	if (gaps.length !== result.contextCompleteness.length) gaps.unshift("部分材料说明无法展示。");
	if (omitted) gaps.unshift(`已隐藏 ${omitted} 张内容无法展示的候选卡。`);
	return {
		...result,
		candidates,
		contextCompleteness: gaps,
		answerText: isTaskLookupTextSafeForAgent(result.answerText) ? result.answerText : "本次查询的摘要无法展示。",
	};
}
