import { describe, expect, it } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import { preserveRuntimeOnlySessionFieldsFromSameGeneration } from "../../../src/core/browser-task-session-summary-projection";
import { buildTaskInterruptionEvidence, mergeSummaryWithFacets } from "../../../src/core/session-activity";
import { classifyTaskInterruptionError } from "../../../src/core/task-interruption-message";
import {
	extractTaskInterruptionErrorLine,
	sanitizeTaskInterruptionMessage,
} from "../../../src/terminal/task-interruption-message";

describe("中断证据与归属", () => {
	const running = mergeSummaryWithFacets(createDefaultAcpSummary("task-1", "omp"), {
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		runtimeSessionIncarnationId: "incarnation-1",
		pid: 10,
	});
	const failure = mergeSummaryWithFacets(running, {
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "error",
		reviewReason: "error",
		interruptionEvidence: buildTaskInterruptionEvidence(running, "connection_timeout", 123),
	});

	it("同一异常的刷新不重写发生时刻，重试和换代清除旧证据", () => {
		const refreshed = mergeSummaryWithFacets(failure, { updatedAt: failure.updatedAt + 500 });
		expect(refreshed.interruptionEvidence?.observedAtMs).toBe(123);
		expect(
			mergeSummaryWithFacets(failure, { runtimeSessionIncarnationId: "incarnation-2" }).interruptionEvidence,
		).toBeNull();
		const retry = mergeSummaryWithFacets(failure, { turnOwner: "agent", liveness: "live", userTurnKind: null });
		expect(retry.interruptionEvidence).toBeNull();
	});

	it("旧页面保存同代同轮时保留原因，显式清空或换轮时不补旧值", () => {
		const { interruptionEvidence, ...old } = failure;
		const keep = preserveRuntimeOnlySessionFieldsFromSameGeneration;
		expect(keep(failure, old).interruptionEvidence).toEqual(interruptionEvidence);
		expect(keep(failure, { ...old, interruptionEvidence: null }).interruptionEvidence).toBeNull();
		expect(keep(failure, { ...old, agentResponseGenerationTurnSequence: 2 }).interruptionEvidence).toBeUndefined();
	});

	it("只提取整行明确错误，兼容转义序列和鼠标事件，保留最后一次错误", () => {
		const last = "Error: account/read failed: workspace routing discovery timed out";
		for (const prefix of ["\x1b[31m", "\x1b[<35;1;24M", "^[[<35;1;24M"]) {
			const line = extractTaskInterruptionErrorLine(`Error: connection timed out\r\n${prefix}${last}\x1b[0m\r\n`);
			expect(line).toBe(last);
			expect(classifyTaskInterruptionError(line ?? "")).toBe("routing_timeout");
		}
		expect(extractTaskInterruptionErrorLine("用户举例 Error: connection timed out")).toBeNull();
		expect(classifyTaskInterruptionError("stream disconnected before completion")).toBe("connection_lost");
		expect(classifyTaskInterruptionError("connection timed out")).toBe("connection_timeout");
		expect(classifyTaskInterruptionError("timeout")).toBeNull();
		const routing =
			"Error: account/read failed: account/read failed: workspace routing discovery failed (code -32603)";
		expect(classifyTaskInterruptionError(routing)).toBe("routing_failed");
		expect(
			classifyTaskInterruptionError(
				"Kanban 原生控制宿主失败：account/read failed: workspace routing discovery failed",
			),
		).toBe("routing_failed");
		expect(classifyTaskInterruptionError("Error: workspace routing discovery timed out")).toBe("routing_timeout");
		expect(classifyTaskInterruptionError(`Error: 用户引用 ${routing}`)).toBeNull();
		expect(classifyTaskInterruptionError(`${routing} 怎么解决`)).toBeNull();
	});
});

describe("中断诊断原文的落盘与再次读取", () => {
	it.each([
		"API Error: 529 overloaded",
		"Error: ENOENT: no such file or directory",
		"Error: request failed (status=503)",
		"Failed to start the omp ACP session: connection timed out",
		"omp requires authentication before it can start an ACP session. Run `omp` in a terminal once to sign in, then start the task again.",
		'"omp" was not found on PATH, so the omp ACP session cannot start. Install it and restart Kanban so the new PATH entry is inherited.',
		'Failed to launch "codex". Command not found. Install a supported agent CLI and select it in Settings.',
		'Failed to launch "claude": spawn claude ENOENT',
		"会话宿主通信失败：connection lost",
		"Kanban 原生控制宿主失败：connection reset",
		"无法确认复刻首条消息是否已被取走，已停止本次投递。请核对子会话，再次手动续接将不补发。",
		"Selected model is at capacity. Please try a different model.",
		"unexpected status 503 Service Unavailable",
		"stream disconnected before completion: Transport error: network error: error decoding response body",
	])("保留已知格式 %s", (message) => {
		expect(sanitizeTaskInterruptionMessage(message)).toBe(message);
	});

	it("先遮盖 URL、邮箱和凭据，再验证错误及 ESM 栈帧，重复脱敏不丢失原文", () => {
		const sample = "x".repeat(16);
		const message = `Error: failed https://example.invalid:443/path%20name?q=1 user@example.invalid api_key="${sample}"\nat Object.<anonymous> (file:///app.ts:8:1)`;
		const expected = "Error: failed [URL] [EMAIL] [REDACTED]\nat Object.<anonymous> ([URL])";
		expect(sanitizeTaskInterruptionMessage(message)).toBe(expected);
		expect(extractTaskInterruptionErrorLine(expected)).toBe(expected);
		expect(sanitizeTaskInterruptionMessage(expected)).toBe(expected);
		expect(sanitizeTaskInterruptionMessage("Error: connect ETIMEDOUT 127.0.0.1:443")).toBe(
			"Error: connect ETIMEDOUT [URL]",
		);
	});

	it("累计 stderr 从完整的配置日志后提取末尾错误，保留常见 Node 堆栈并遮盖 ESM 地址", () => {
		const error = [
			"Error: connection lost",
			"at async fn (file:///app.mjs:2:1)",
			"at new Client (/node_modules/@scope/pkg+client/file.js:10:2)",
			"at Server.emit [as emit] (/app/server.js:5:1)",
			"at ModuleJob.run (node:internal/modules/esm/module_job:222:25)",
		].join("\n");
		const expected = error.replace("file:///app.mjs:2:1", "[URL]");
		const sanitized = sanitizeTaskInterruptionMessage(`{"debug":false}\n${error}`, "stderr");
		expect(sanitized).toBe(expected);
		expect(extractTaskInterruptionErrorLine(expected)).toBe(expected);
		expect(sanitizeTaskInterruptionMessage(expected)).toBe(expected);
	});

	it.each([
		'{"content":"incomplete\nError: example',
		"API Error: X-Custom: private",
		"Failed to start the omp ACP session: Cookie: sid=private",
		'Failed to launch "cli": Request body: private',
		"Error: unexpected https://example.invalid/path\nprivate https://example.invalid",
		"Error: failed\nprivate task",
		"Error: failed\nX-Unknown: private",
		"Unknown-Field:\nError: private",
		"Error: request failed (status=private)",
		"Prompt: private\nError: example",
		"Request body:\nError: example",
		"Error: quota resets in 3 hours",
		'Error: failed {"content":"private"}',
	])("拒绝请求、未知头、配额和未归属续行 %s", (message) => {
		expect(sanitizeTaskInterruptionMessage(message)).toBeNull();
		expect(sanitizeTaskInterruptionMessage(message, "stderr")).toBeNull();
	});
});
