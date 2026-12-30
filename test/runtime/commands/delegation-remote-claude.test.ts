import { expect, it, vi } from "vitest";
import { executeClaude } from "../../../src/external-delegation/remote-claude";

const query = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
	query,
	tool: (name: string) => ({ name }),
	createSdkMcpServer: () => ({}),
}));

function attempt(stderr: string, failure: "isolation" | "exit" | "disconnect") {
	query.mockImplementation(({ options }: { options: { stderr: (text: string) => void } }) => ({
		close: () => {},
		async *[Symbol.asyncIterator]() {
			options.stderr(stderr);
			if (failure === "isolation") yield { type: "system", subtype: "init", session_id: "unexpected" };
			throw new Error(failure === "exit" ? "Claude Code process exited with code 1" : "connection lost");
		},
	}));
	return executeClaude(
		{ id: "run", prompt: "test", writable: false },
		"session",
		"/tmp",
		vi.fn(),
		new AbortController(),
	);
}
it("不让早前的 429 覆盖隔离校验或断线", async () => {
	await expect(attempt("429", "isolation")).rejects.toThrow("工具隔离");
	await expect(attempt("429", "disconnect")).rejects.toThrow("connection lost");
});
it("仅在通用退出错误时使用明确的认证或限流证据", async () => {
	await expect(attempt("authenticated pid=1401429", "exit")).rejects.toThrow("process exited");
	await expect(attempt("401 unauthorized", "exit")).rejects.toThrow("未登录");
	await expect(attempt("429 rate limit", "exit")).rejects.toThrow("quota");
});
