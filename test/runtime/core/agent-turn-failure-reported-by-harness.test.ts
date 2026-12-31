import { describe, expect, it } from "vitest";
import {
	classifyAgentTurnFailureType,
	describeAgentTurnFailureType,
	isAgentWaitingToSelfResumeAfterUsageLimit,
	resolveAgentTurnFailureDeliveryHold,
	USAGE_LIMIT_SELF_RESUME_GRACE_MS,
	USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS,
} from "../../../src/core/agent-turn-failure-reported-by-harness";
import type { RuntimeAgentTurnFailureReportedByHarness } from "../../../src/core/api-contract";
import { isTaskLookupTextSafeForAgent } from "../../../src/core/quota-blind-prompt-egress-firewall";

const FAILED_AT = 1_700_000_000_000;

function failure(
	overrides: Partial<RuntimeAgentTurnFailureReportedByHarness> = {},
): RuntimeAgentTurnFailureReportedByHarness {
	return {
		failureType: "rate_limit",
		observedAtMs: FAILED_AT,
		runtimeSessionIncarnationId: "incarnation-1",
		turnSequence: 3,
		...overrides,
	};
}

describe("错误归类", () => {
	it.each([
		["rate_limit", "usage_limit"],
		["authentication_failed", "account_or_billing"],
		["oauth_org_not_allowed", "account_or_billing"],
		["account_on_hold", "account_or_billing"],
		["billing_error", "account_or_billing"],
		["cloud_credential_error", "account_or_billing"],
		["server_error", "other"],
		["unknown", "other"],
		["harness 以后新增的类型", "other"],
	] as const)("%s → %s", (failureType, category) => {
		expect(classifyAgentTurnFailureType(failureType)).toBe(category);
	});

	it("触限的兜底文案会被既有的配额出口防线认出来", () => {
		expect(isTaskLookupTextSafeForAgent(describeAgentTurnFailureType("rate_limit"))).toBe(false);
	});
});

describe("空闲回收保护", () => {
	const waiting = (overrides: Partial<RuntimeAgentTurnFailureReportedByHarness>, nowEpochMs: number) =>
		isAgentWaitingToSelfResumeAfterUsageLimit(
			{ runtimeSessionIncarnationId: "incarnation-1", agentTurnFailureReportedByHarness: failure(overrides) },
			nowEpochMs,
		);

	it("触限后到上限之前算在等恢复，到上限那一刻起不算", () => {
		expect(waiting({}, FAILED_AT)).toBe(true);
		expect(waiting({}, FAILED_AT + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS - 1)).toBe(true);
		expect(waiting({}, FAILED_AT + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS)).toBe(false);
	});

	it("只保护触限，且只认报告触限的那个活体", () => {
		expect(waiting({ failureType: "server_error" }, FAILED_AT)).toBe(false);
		expect(waiting({ failureType: "authentication_failed" }, FAILED_AT)).toBe(false);
		expect(waiting({ runtimeSessionIncarnationId: "incarnation-0" }, FAILED_AT)).toBe(false);
		expect(isAgentWaitingToSelfResumeAfterUsageLimit({ runtimeSessionIncarnationId: "incarnation-1" }, 0)).toBe(
			false,
		);
	});
});

describe("排队消息暂扣与四种放行条件", () => {
	const hold = (
		record: RuntimeAgentTurnFailureReportedByHarness | null,
		nowEpochMs: number,
		input: { releasedByUserAtEpochMs?: number; usageLimitResetsAtMs?: number | null } = {},
	) =>
		resolveAgentTurnFailureDeliveryHold({
			summary: { agentTurnFailureReportedByHarness: record },
			releasedByUserAtEpochMs: input.releasedByUserAtEpochMs,
			usageLimitResetsAtMs: input.usageLimitResetsAtMs ?? null,
			nowEpochMs,
		});

	it.each(["rate_limit", "authentication_failed", "billing_error"])("%s 期间暂扣，只说错误类型", (failureType) => {
		expect(hold(failure({ failureType }), FAILED_AT + 1)).toEqual({ failureType });
	});

	it.each(["server_error", "unknown", "invalid_request"])("%s 不扣消息", (failureType) => {
		expect(hold(failure({ failureType }), FAILED_AT + 1)).toBeNull();
	});

	it("会话恢复：记录随新的一轮清除，立即放行", () => {
		expect(hold(null, FAILED_AT + 1)).toBeNull();
	});

	it("到了恢复时刻：留出 Claude 自己继续的余量后放行", () => {
		const usageLimitResetsAtMs = FAILED_AT + 60 * 60_000;
		const endsAtEpochMs = usageLimitResetsAtMs + USAGE_LIMIT_SELF_RESUME_GRACE_MS;
		expect(hold(failure(), endsAtEpochMs - 1, { usageLimitResetsAtMs })).not.toBeNull();
		expect(hold(failure(), endsAtEpochMs, { usageLimitResetsAtMs })).toBeNull();
	});

	it("超时：恢复时刻未知或远在上限之后，都在上限放行", () => {
		const timesOutAt = FAILED_AT + USAGE_LIMIT_SELF_RESUME_MAXIMUM_WAIT_MS;
		for (const usageLimitResetsAtMs of [null, FAILED_AT + 5 * 24 * 60 * 60_000]) {
			expect(hold(failure(), timesOutAt - 1, { usageLimitResetsAtMs })).not.toBeNull();
			expect(hold(failure(), timesOutAt, { usageLimitResetsAtMs })).toBeNull();
		}
	});

	it("用户手动放行：只对放行之前的失败有效，放行后又触限则重新暂扣", () => {
		const releasedByUserAtEpochMs = FAILED_AT + 1;
		expect(hold(failure(), FAILED_AT + 2, { releasedByUserAtEpochMs })).toBeNull();
		expect(
			hold(failure({ observedAtMs: FAILED_AT + 10 }), FAILED_AT + 11, { releasedByUserAtEpochMs }),
		).not.toBeNull();
	});
});
