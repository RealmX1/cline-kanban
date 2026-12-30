import { randomUUID } from "node:crypto";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { hostEnvironment, type Outcome } from "./hosts";
import type { RemoteRequest, Tool } from "./remote-protocol";

export async function executeClaude(
	request: RemoteRequest,
	nativeId: string,
	cwd: string,
	call: Tool,
	controller: AbortController,
): Promise<Outcome> {
	let initialized = false;
	const proxy = (name: string) => async (args: Record<string, unknown>) => {
		try {
			if (!initialized) throw new Error("Claude 初始化未确认");
			const text = await call(randomUUID(), name, args);
			return { content: [{ type: "text" as const, text }] };
		} catch (error) {
			return {
				isError: true,
				content: [{ type: "text" as const, text: error instanceof Error ? error.message : "工具调用失败" }],
			};
		}
	};
	const path = z.string().min(1).max(4096);
	const tools: NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]> = [
		tool("read", "读取任务工作区相对路径的文件", { path }, proxy("read")),
		tool("list", "列出任务工作区目录", { path: path.optional() }, proxy("list")),
		tool("search", "搜索任务工作区文本", { query: z.string().min(1) }, proxy("search")),
		tool("diff", "读取任务改动", {}, proxy("diff")),
	];
	if (request.writable)
		tools.push(
			tool("write", "申请写入任务工作区相对路径的文件", { path, content: z.string() }, proxy("write")),
			tool("command", "申请在任务所属设备执行命令", { command: z.string().min(1) }, proxy("command")),
		);
	const allowedTools = tools.map((item) => `mcp__owner__${item.name}`);
	const env = hostEnvironment("claude");
	let diagnosis = "";
	const stream = query({
		prompt: request.prompt,
		options: {
			cwd,
			env,
			pathToClaudeCodeExecutable: "claude",
			stderr: (line) => {
				if (!line.trim()) return;
				diagnosis = "";
				if (
					/unauthorized|authentication[_ ](?:failed|error|required)|not logged in|please run \/login|\b(?:401|403)\b|invalid api key/i.test(
						line,
					)
				)
					diagnosis = "Claude 未登录或认证失败。";
				else if (/quota (?:exceeded|exhausted)|rate limit|\b429\b|usage limit/i.test(line))
					diagnosis = "Claude quota 或 rate limit 已达上限。";
				else if (/unknown option|unrecognized option|unknown flag/i.test(line))
					diagnosis = "Claude CLI 版本不支持受限工具参数，宿主不可用。";
			},
			abortController: controller,
			...(request.nativeId ? { resume: nativeId } : { sessionId: nativeId }),
			model: request.model,
			tools: [],
			allowedTools,
			permissionMode: "dontAsk",
			settingSources: [],
			settings: { disableAllHooks: true, disableSkillShellExecution: true },
			strictMcpConfig: true,
			mcpServers: { owner: createSdkMcpServer({ name: "owner", tools }) },
			extraArgs: { restricted: null, "disable-slash-commands": null },
			systemPrompt:
				"你是受委派的 Claude。任务工作区在另一台设备上，只能通过 owner MCP 查询或申请操作。工具报错时说明原因，禁止改用本机路径。",
		},
	});
	try {
		let model: string | undefined;
		for await (const message of stream) {
			diagnosis = "";
			if (message.type === "system" && message.subtype === "init") {
				if (
					message.session_id !== nativeId ||
					message.tools.some((name) => !allowedTools.includes(name)) ||
					message.mcp_servers.length !== 1 ||
					message.mcp_servers.some((server) => server.name !== "owner" || server.status !== "connected") ||
					allowedTools.some((name) => !message.tools.includes(name))
				) {
					throw new Error("Claude 会话身份或工具隔离检查失败。");
				}
				initialized = true;
				model = message.model;
			}
			if (message.type !== "result") continue;
			if (!initialized) throw new Error("Claude 未确认工具隔离与会话身份。");
			if (message.subtype !== "success") throw new Error(message.errors.join("\n") || message.subtype);
			if (message.is_error || !message.result.trim()) throw new Error(message.result || "Claude 未返回有效报告。");
			return {
				report: message.result,
				nativeId: message.session_id,
				model: model ?? Object.keys(message.modelUsage)[0],
				raw: JSON.stringify(message),
			};
		}
		throw new Error("Claude 未正常结束。");
	} catch (error) {
		// 只补充 SDK 缺少具体原因的进程退出错误，不能掩盖隔离校验、协议错误或主动中止。
		if (
			!controller.signal.aborted &&
			diagnosis &&
			error instanceof Error &&
			/^Claude Code process exited with code \d+\b/.test(error.message)
		)
			throw new Error(diagnosis, { cause: error });
		throw error;
	} finally {
		stream.close();
	}
}
