import { describe, expect, it, vi } from "vitest";

import {
	formatTaskSessionStartDiagnosticLine,
	measureTaskSessionStartupPhase,
	startTaskSessionPhaseTimer,
} from "../../../src/diagnostics/task-session-start-diagnostics-logger";

// 这个文件只核对诊断内容与调用方返回值，不让异步追加跨过测试结束边界。
vi.mock("node:fs/promises", () => ({
	mkdir: vi.fn(async () => undefined),
	appendFile: vi.fn(async () => undefined),
}));

describe("task-session-start diagnostics logger", () => {
	it("锁等待、返回失败和抛错各留一条失败计时，保留原响应与异常且不写私有正文", async () => {
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const phase = {
			workspaceId: "workspace",
			taskId: "task",
			requestedAgentId: null,
			effectiveAgentId: null,
			phase: "test_phase",
		};
		try {
			startTaskSessionPhaseTimer(phase)(false);
			const result = { ok: false, output: "private-data" };
			expect(await measureTaskSessionStartupPhase(phase, async () => result, { failed: (value) => !value.ok })).toBe(
				result,
			);
			const error = new Error("private-data");
			await expect(
				measureTaskSessionStartupPhase(
					phase,
					async () => {
						throw error;
					},
					{ omitErrorDetails: true },
				),
			).rejects.toBe(error);
			const lines = write.mock.calls
				.map(([value]) => String(value))
				.filter((line) => line.includes("phase=test_phase"));
			expect(lines).toHaveLength(3);
			for (const line of lines) {
				expect(line).toContain("event=phase_failed");
				expect(line).toMatch(/phaseDurationMs=\d+/u);
				expect(line).not.toContain("private-data");
			}
		} finally {
			write.mockRestore();
		}
	});
	it("formats the launch phase, elapsed time, error, and observed live session on one searchable line", () => {
		const line = formatTaskSessionStartDiagnosticLine(
			{
				event: "failed",
				workspaceId: "my-ai-setup",
				taskId: "w0n47",
				requestedAgentId: "claude",
				effectiveAgentId: "claude",
				phase: "capture_initial_turn_checkpoint",
				elapsedMs: 217_871,
				phaseDurationMs: 123,
				runtimeSessionIncarnationId: "isolated-runtime-incarnation",
				error: "response transport closed",
				session: {
					state: "running",
					turnOwner: "agent",
					liveness: "live",
					pid: 79_712,
					startedAt: 1785361949203,
					updatedAt: 1785362167074,
				},
			},
			"2026-07-30T05:56:07.074Z",
		);

		expect(line).toContain("event=failed");
		expect(line).toContain("taskId=w0n47");
		expect(line).toContain("phase=capture_initial_turn_checkpoint");
		expect(line).toContain("elapsedMs=217871");
		expect(line).toContain("phaseDurationMs=123");
		expect(line).toContain("runtimeSessionIncarnationId=isolated-runtime-incarnation");
		expect(line).toContain('"liveness":"live"');
		expect(line).toContain('error="response transport closed"');
		expect(line).toContain("requestedTerminalColumns=null");
		expect(line).toContain("requestedTerminalRows=null");
	});

	it("记录浏览器请求的终端列数和行数，便于定位手机后台启动尺寸", () => {
		const line = formatTaskSessionStartDiagnosticLine(
			{
				event: "runtime_started",
				workspaceId: "mobile-startup-project",
				taskId: "mobile-startup-task",
				requestedAgentId: "codex",
				effectiveAgentId: "codex",
				requestedTerminalColumns: 43,
				requestedTerminalRows: 50,
				phase: "start_pty_terminal_runtime_session",
				elapsedMs: 80,
				error: null,
				session: null,
			},
			"2026-10-19T10:00:00.000Z",
		);
		expect(line).toContain("requestedTerminalColumns=43");
		expect(line).toContain("requestedTerminalRows=50");
	});
});
