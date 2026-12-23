import { describe, expect, it } from "vitest";

import {
	buildTaskMessageCancelResult,
	resolveTaskMessageCancelResult,
	toTaskMessageCommandResult,
} from "../../../src/commands/task";
import type {
	TaskMessageInjectionRecord,
	TaskMessageTerminalDeliveryFailureReason,
	TaskMessageTerminalDeliveryStatus,
} from "../../../src/core/task-message-injection-ledger";

function buildRecord(
	terminalDeliveryStatus: TaskMessageTerminalDeliveryStatus,
	failureReason?: TaskMessageTerminalDeliveryFailureReason,
): TaskMessageInjectionRecord {
	return {
		task_id: "task-cancel-receipt",
		source: "rvf",
		idempotency_key: "key-cancel-receipt",
		prompt_sha256: "0".repeat(64),
		message_id: "terminal:task-cancel-receipt:key-cancel-receipt",
		terminal_delivery_status: terminalDeliveryStatus,
		...(failureReason ? { terminal_delivery_failure_reason: failureReason } : {}),
		terminal_delivery_status_updated_at: "2026-08-12T00:00:00.000Z",
		created_at: "2026-08-12T00:00:00.000Z",
	};
}

describe("message-cancel 回执：只有确认进入 agent 才算 already_delivered", () => {
	it("原生补证后查询与取消均承认接受，保留原失败审计", () => {
		const record = buildRecord("delivery_failed", "submit_confirmation_budget_exhausted");
		record.claude_inbox_delivery = {
			nativeSessionId: "session",
			messageId: "27a46854-1ab1-4324-beb7-9f5ec7218d29",
			runtimeSessionIncarnationId: "incarnation",
			senderPid: 123,
			nativeEventId: "event",
		};
		const receipt = toTaskMessageCommandResult(record);
		const cancelled = buildTaskMessageCancelResult({ record, runtimeCancelResult: "no_pending_delivery" });
		expect(receipt.native_acceptance).toEqual({ channel: "claude_inbox", native_event_id: "event" });
		expect(cancelled).toMatchObject({
			cancel_result: "already_delivered",
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted",
			native_acceptance: receipt.native_acceptance,
		});
		expect(cancelled.submission_may_have_started).toBeUndefined();
		expect(cancelled.next_action).toBeUndefined();
	});

	it("已落定为 delivery_failed{no_active_terminal_session} 时不谎报已送达", () => {
		expect(
			buildTaskMessageCancelResult({
				record: buildRecord("delivery_failed", "no_active_terminal_session"),
				runtimeCancelResult: null,
			}),
		).toMatchObject({
			cancel_result: "cancelled_before_delivery",
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "no_active_terminal_session",
		});
	});

	it.each<TaskMessageTerminalDeliveryFailureReason>([
		"superseded_by_later_delivery",
		"agent_awaiting_user_decision_timeout",
	])("已落定为 delivery_failed{%s} 时报未送达，真实 reason 原样带出", (reason) => {
		const result = buildTaskMessageCancelResult({
			record: buildRecord("delivery_failed", reason),
			runtimeCancelResult: null,
		});
		expect(result.cancel_result).toBe("cancelled_before_delivery");
		expect(result.terminal_delivery_failure_reason).toBe(reason);
		expect(result.submission_may_have_started).toBeUndefined();
	});

	// 已交给 agent、只是没取得接收证据：既不能报「已送达」（49 分钟事故的形态），也不能报「已拦下」——
	// 取消什么也没拦住，报拦下会诱导调用方换 key 重发、把同一段话送两遍（Claude 粘贴投递实测多数已送达）。
	it.each<TaskMessageTerminalDeliveryFailureReason>([
		"runtime_restarted_before_confirmation",
		"submit_confirmation_budget_exhausted",
		"codex_native_prompt_delivery_unconfirmed",
	])("已落定为 delivery_failed{%s} 时报结果未确认，并提示不要换 key 重发", (reason) => {
		const result = buildTaskMessageCancelResult({
			record: buildRecord("delivery_failed", reason),
			runtimeCancelResult: null,
		});
		expect(result).toMatchObject({
			cancel_result: "delivery_outcome_unconfirmed",
			terminal_delivery_failure_reason: reason,
			submission_may_have_started: true,
			next_action: expect.stringContaining("不要换新 key 重发"),
		});
	});

	it("已落定为 delivery_failed{cancelled_before_delivery} 时幂等地报取消成功", () => {
		expect(
			buildTaskMessageCancelResult({
				record: buildRecord("delivery_failed", "cancelled_before_delivery"),
				runtimeCancelResult: null,
			}).cancel_result,
		).toBe("cancelled_before_delivery");
	});

	it.each<TaskMessageTerminalDeliveryStatus>([
		"delivered_and_submit_confirmed",
		"delivered_queued_behind_active_agent_turn",
	])("确认送达的终态 %s 才报 already_delivered", (status) => {
		expect(
			buildTaskMessageCancelResult({ record: buildRecord(status), runtimeCancelResult: null }).cancel_result,
		).toBe("already_delivered");
	});
});

describe("message-cancel 回执：等账本追上 runtime 的落定（fire-and-forget 回写竞态）", () => {
	it("tRPC 已返回但账本回写还没落盘时，不把「已拦下」读成 already_delivered", async () => {
		// runtime 的取消是同步返回的，账本回写走投递登记 observer 里 void 掉的那次写；
		// 第一次读到的必然还是 pending —— 旧实现在这里就直接出回执，于是谎报已送达。
		const reads: TaskMessageInjectionRecord[] = [
			buildRecord("accepted_pending_submit_confirmation"),
			buildRecord("accepted_pending_submit_confirmation"),
			buildRecord("delivery_failed", "cancelled_before_delivery"),
		];
		let readCount = 0;
		const slept: number[] = [];
		const result = await resolveTaskMessageCancelResult({
			runtimeCancelResult: "cancelled_before_delivery",
			readRecord: async () => reads[Math.min(readCount++, reads.length - 1)] as TaskMessageInjectionRecord,
			settleTimeoutMs: 5_000,
			pollIntervalMs: 10,
			sleep: async (ms) => {
				slept.push(ms);
			},
		});
		expect(result).toMatchObject({
			cancel_result: "cancelled_before_delivery",
			terminal_delivery_status: "delivery_failed",
			terminal_delivery_failure_reason: "cancelled_before_delivery",
		});
		expect(readCount).toBe(3);
		expect(slept).toEqual([10, 10]);
	});

	it("账本收敛超时仍 pending 时，用 runtime 的权威结论出 cancel_result 并如实带出非终态", async () => {
		let elapsed = 0;
		const result = await resolveTaskMessageCancelResult({
			runtimeCancelResult: "already_delivered",
			readRecord: async () => buildRecord("accepted_pending_submit_confirmation"),
			settleTimeoutMs: 100,
			pollIntervalMs: 50,
			now: () => elapsed,
			sleep: async (ms) => {
				elapsed += ms;
			},
		});
		expect(result).toMatchObject({
			cancel_result: "already_delivered",
			terminal_delivery_status: "accepted_pending_submit_confirmation",
		});
	});

	it("runtime 手里没有在途投递（no_pending_delivery）时不报已送达", async () => {
		let elapsed = 0;
		expect(
			(
				await resolveTaskMessageCancelResult({
					runtimeCancelResult: "no_pending_delivery",
					readRecord: async () => buildRecord("accepted_pending_submit_confirmation"),
					settleTimeoutMs: 100,
					pollIntervalMs: 50,
					now: () => elapsed,
					sleep: async (ms) => {
						elapsed += ms;
					},
				})
			).cancel_result,
		).toBe("cancelled_before_delivery");
	});
});

describe("message / message-status 回执：可能已送达时给出下一步提示", () => {
	it("可能已送达的失败带 submission_may_have_started 与 next_action，确定失败与送达不带", () => {
		expect(
			toTaskMessageCommandResult(buildRecord("delivery_failed", "submit_confirmation_budget_exhausted")),
		).toMatchObject({ submission_may_have_started: true, next_action: expect.stringContaining("message-status") });
		for (const record of [
			buildRecord("delivery_failed", "no_active_terminal_session"),
			buildRecord("delivered_and_submit_confirmed"),
		]) {
			const result = toTaskMessageCommandResult(record);
			expect(result.submission_may_have_started).toBeUndefined();
			expect(result.next_action).toBeUndefined();
		}
	});

	it("原生独立回合的失败只在记着「提交可能开始」时提示可能已送达；不可改判的原因不承诺复查会更新", () => {
		const preflight = buildRecord("delivery_failed", "native_independent_user_turn_session_replaced");
		expect(toTaskMessageCommandResult(preflight).submission_may_have_started).toBeUndefined();
		expect(toTaskMessageCommandResult({ ...preflight, submission_may_have_started: true }).next_action).not.toContain(
			"更新为送达",
		);
		expect(
			toTaskMessageCommandResult(buildRecord("delivery_failed", "runtime_restarted_before_confirmation"))
				.next_action,
		).toContain("更新为送达");
	});

	it("等空闲时确定未写入的失败允许换 key 重发，丢失过门镜像的在途失败仍保持未知", () => {
		const record = {
			...buildRecord("delivery_failed", "session_ended_before_delivery"),
			agent_idle_wait_deadline_at: "2026-08-12T02:00:00.000Z",
			submission_may_have_started: false,
		};
		expect(
			toTaskMessageCommandResult({ ...record, submission_may_have_started: undefined }).submission_may_have_started,
		).toBeUndefined();
		expect(
			toTaskMessageCommandResult({ ...record, agent_idle_gate_passed_at: record.created_at })
				.submission_may_have_started,
		).toBe(false);
		for (const result of [
			toTaskMessageCommandResult(record),
			buildTaskMessageCancelResult({ record, runtimeCancelResult: null }),
		]) {
			expect(result).toMatchObject({
				submission_may_have_started: false,
				next_action: expect.stringContaining("可以换新 key 重发"),
			});
		}
		expect(
			toTaskMessageCommandResult({
				...record,
				terminal_delivery_failure_reason: "runtime_restarted_before_confirmation",
				submission_may_have_started: true,
			}),
		).toMatchObject({ submission_may_have_started: true, next_action: expect.stringContaining("不要换新 key 重发") });
	});

	it("迟到改判后的回执带出原失败对照", () => {
		const late_delivery_confirmation = {
			confirmed_at: "2026-11-28T09:30:00.000Z",
			previous_terminal_delivery_status: "delivery_failed" as const,
			previous_terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted" as const,
			previous_terminal_delivery_status_updated_at: "2026-11-28T09:29:57.000Z",
		};
		expect(
			toTaskMessageCommandResult({ ...buildRecord("delivered_and_submit_confirmed"), late_delivery_confirmation }),
		).toMatchObject({ terminal_delivery_status: "delivered_and_submit_confirmed", late_delivery_confirmation });
	});
});
