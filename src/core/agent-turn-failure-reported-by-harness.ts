// harness 明确报告「这一回合因错误结束」之后的全部判据：错误归类、空闲回收保护、排队消息暂扣。
// 纯函数，且只有类型导入——hooks CLI 每次触发都会加载本文件。
//
// 记录与 userTurnKind=error 在同一次写入里落定，开始新的 agent 回合即清除（mergeSummaryWithFacets）。
// 因此「记录在场」等价于「最近一轮以这个错误结束，之后还没有新的一轮」，这里不再重复判断 facet。
import type { RuntimeAgentTurnFailureReportedByHarness, RuntimeTaskSessionSummary } from "./api-contract";

// Claude Code 触限后留在原会话里等限制解除，到点自己继续（订阅登录的交互会话默认如此）。5 小时窗口加半小时余量；
// 超过后不再当作「正在等恢复」：会话照常回收，排队消息照常投递。
export const USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS = 5.5 * 60 * 60 * 1000;

// 到了恢复时刻，Claude 还要一会儿才真正继续（Claude Code 2.1.x 实测约 50–95 秒）。这段时间里发消息会取代它自己的
// 继续，原任务就停在那里，所以放行留出余量。
export const USAGE_LIMIT_SELF_RESUME_GRACE_MS = 3 * 60 * 1000;

const ACCOUNT_OR_BILLING_FAILURE_TYPES: ReadonlySet<string> = new Set([
	"authentication_failed",
	"oauth_org_not_allowed",
	"account_on_hold",
	"billing_error",
	"cloud_credential_error",
]);

// 触限、登录与账单错误在解除之前，再发多少条消息都是同样的失败；其余错误（5xx、断网、请求本身有问题）不扣消息。
export function classifyAgentTurnFailureType(failureType: string): "usage_limit" | "account_or_billing" | "other" {
	if (failureType === "rate_limit") return "usage_limit";
	return ACCOUNT_OR_BILLING_FAILURE_TYPES.has(failureType) ? "account_or_billing" : "other";
}

export function describeAgentTurnFailureType(failureType: string): string {
	const category = classifyAgentTurnFailureType(failureType);
	if (category === "usage_limit") return "已达到使用上限";
	if (category === "account_or_billing") return "登录或账单错误";
	return failureType === "server_error" ? "服务端错误或网络中断" : `出错停下（${failureType}）`;
}

// 当前这个活体最近一轮的触限记录。Claude 的等待只存在于报告触限的那个活体里，换代后等待已经没有了。
export function readUsageLimitFailureOfCurrentAgentProcess(
	summary: Pick<RuntimeTaskSessionSummary, "agentTurnFailureReportedByHarness" | "runtimeSessionIncarnationId">,
): RuntimeAgentTurnFailureReportedByHarness | null {
	const failure = summary.agentTurnFailureReportedByHarness;
	return failure &&
		classifyAgentTurnFailureType(failure.failureType) === "usage_limit" &&
		failure.runtimeSessionIncarnationId === (summary.runtimeSessionIncarnationId ?? null)
		? failure
		: null;
}

// 空闲回收要保护到什么时候；null = 不在等恢复。
export function resolveUsageLimitSelfResumeProtectionEndsAtMs(
	summary: Pick<RuntimeTaskSessionSummary, "agentTurnFailureReportedByHarness" | "runtimeSessionIncarnationId">,
): number | null {
	const failure = readUsageLimitFailureOfCurrentAgentProcess(summary);
	return failure ? failure.observedAtMs + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS : null;
}

export function isAgentWaitingToSelfResumeAfterUsageLimit(
	summary: Pick<RuntimeTaskSessionSummary, "agentTurnFailureReportedByHarness" | "runtimeSessionIncarnationId">,
	nowEpochMs: number,
): boolean {
	const protectionEndsAtMs = resolveUsageLimitSelfResumeProtectionEndsAtMs(summary);
	return protectionEndsAtMs !== null && nowEpochMs < protectionEndsAtMs;
}

export interface AgentTurnFailureDeliveryHold {
	failureType: string;
}

// 排队消息此刻是否因上一轮的错误暂扣。四种放行条件任一满足即返回 null：会话恢复（记录已随新回合清除）、
// 到了恢复时刻、超时、用户在失败之后手动放行。限额与登录跟着账号走，会话换代不解除，所以不比对活体。
export function resolveAgentTurnFailureDeliveryHold(input: {
	summary: Pick<RuntimeTaskSessionSummary, "agentTurnFailureReportedByHarness">;
	releasedByUserAtEpochMs: number | null | undefined;
	// 触限的恢复时刻；不知道就给 null，按固定上限放行。只有投递器读得到（见其 usageLimitResetByTaskKey）。
	usageLimitResetsAtMs: number | null;
	nowEpochMs: number;
}): AgentTurnFailureDeliveryHold | null {
	const failure = input.summary.agentTurnFailureReportedByHarness;
	if (!failure || classifyAgentTurnFailureType(failure.failureType) === "other") return null;
	if (input.releasedByUserAtEpochMs != null && input.releasedByUserAtEpochMs >= failure.observedAtMs) return null;
	const timesOutAtMs = failure.observedAtMs + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS;
	const endsAtEpochMs =
		input.usageLimitResetsAtMs === null
			? timesOutAtMs
			: Math.min(timesOutAtMs, input.usageLimitResetsAtMs + USAGE_LIMIT_SELF_RESUME_GRACE_MS);
	return input.nowEpochMs < endsAtEpochMs ? { failureType: failure.failureType } : null;
}
