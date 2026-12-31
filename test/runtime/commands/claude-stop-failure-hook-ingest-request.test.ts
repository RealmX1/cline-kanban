// 真实 hook CLI 收到 StopFailure 后发给运行时的请求。stdin 字段取自 Claude Code 2.1.357 交互会话的实测样本。
import { spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { type RuntimeHookIngestRequest, runtimeHookIngestRequestSchema } from "../../../src/core/api-contract";
import { createTempDir } from "../../utilities/temp-dir";

function createIsolatedHome() {
	const home = createTempDir("claude-stop-failure-hook-cli-");
	onTestFinished(home.cleanup);
	return home;
}

async function ingestThroughRealHookCli(
	source: "claude" | "kimi",
	payload: Record<string, unknown>,
	home = createIsolatedHome(),
): Promise<RuntimeHookIngestRequest> {
	const requestBodies: string[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += String(chunk);
		});
		request.on("end", () => {
			requestBodies.push(body);
			const result = { result: { data: { ok: true } } };
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify(request.url?.includes("batch=1") ? [result] : result));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const child = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			"src/kanban-agent-hook-cli.ts",
			"hooks",
			"ingest",
			"--event",
			"to_review",
			"--source",
			source,
		],
		{
			env: {
				NODE_OPTIONS: process.env.NODE_OPTIONS,
				HOME: home.path,
				PATH: process.env.PATH,
				KANBAN_RUNTIME_PORT: String((server.address() as AddressInfo).port),
				KANBAN_HOOK_TASK_ID: "isolated-task",
				KANBAN_HOOK_WORKSPACE_ID: "isolated-workspace",
			},
			stdio: ["pipe", "ignore", "pipe"],
		},
	);
	let standardError = "";
	child.stderr.on("data", (chunk) => {
		standardError += String(chunk);
	});
	child.stdin.end(JSON.stringify(payload));
	const exitCode = await new Promise<number | null>((resolve) => child.on("exit", resolve));
	expect({ exitCode, standardError }).toMatchObject({ exitCode: 0 });
	const body = JSON.parse(requestBodies[0] ?? "null") as Record<string, unknown>;
	return runtimeHookIngestRequestSchema.parse(body["0"] ?? body);
}

const nativePayload = {
	session_id: "00000000-0000-4000-8000-000000000001",
	transcript_path: "/isolated/.claude/projects/task/00000000-0000-4000-8000-000000000001.jsonl",
	cwd: "/isolated",
	hook_event_name: "StopFailure",
};

describe("StopFailure 经 hook CLI 上报", { timeout: 60_000 }, () => {
	it("Claude：带上错误类型原文，界面文案取 Claude 自己给出的说明", async () => {
		const request = await ingestThroughRealHookCli("claude", {
			...nativePayload,
			error: "authentication_failed",
			last_assistant_message: "测试用的登录失效提示",
		});
		expect(request).toMatchObject({
			event: "to_review",
			agentTurnFailureTypeReportedByHarness: "authentication_failed",
			metadata: {
				source: "claude",
				hookEventName: "StopFailure",
				finalMessage: "测试用的登录失效提示",
				activityText: "Failed turn: 测试用的登录失效提示",
			},
		});
		expect(request.hookEventFiredInsideSubagentContext).toBeUndefined();
	});

	it("Claude 触限：只留原因，原文里的恢复时刻不离开 hook 进程，也不进通知留档", async () => {
		const home = createIsolatedHome();
		const request = await ingestThroughRealHookCli(
			"claude",
			{
				...nativePayload,
				error: "rate_limit",
				error_details: "resets 3:45pm",
				last_assistant_message: "You've hit your session limit · resets 3:45pm",
			},
			home,
		);
		expect(request.agentTurnFailureTypeReportedByHarness).toBe("rate_limit");
		expect(request.metadata?.finalMessage).toBe("已达到使用上限");
		expect(JSON.stringify(request)).not.toContain("3:45pm");
		const archiveDirectory = join(home.path, ".cline", "kanban", "notification-lifecycle-archive");
		const archived = readdirSync(archiveDirectory)
			.map((name) => readFileSync(join(archiveDirectory, name), "utf8"))
			.join("");
		expect(archived).toContain("已达到使用上限");
		expect(archived).not.toContain("3:45pm");
	});

	it("Claude：缺少错误类型记 unknown，缺少说明用兜底文案，不沿用上一轮的正文", async () => {
		const request = await ingestThroughRealHookCli("claude", nativePayload);
		expect(request.agentTurnFailureTypeReportedByHarness).toBe("unknown");
		expect(request.metadata?.finalMessage).toBe("出错停下（unknown）");
	});

	it("Claude 子代理的 StopFailure 标明来自子代理", async () => {
		const request = await ingestThroughRealHookCli("claude", {
			...nativePayload,
			error: "rate_limit",
			agent_id: "isolated-subagent",
			agent_type: "general-purpose",
		});
		expect(request.hookEventFiredInsideSubagentContext).toBe(true);
	});

	it("Kimi 的 StopFailure 保持原样，不带 Claude 专用字段", async () => {
		const request = await ingestThroughRealHookCli("kimi", { ...nativePayload, error: "rate_limit" });
		expect(request.agentTurnFailureTypeReportedByHarness).toBeUndefined();
		expect(request.metadata?.hookEventName).toBe("StopFailure");
	});
});
