import type { Command } from "commander";
import { createRuntimeTrpcClient, printJson } from "./task";

// 普通 CLI 只提供运行健康状态。账号、用量、历史和管理动作走已验证的本机浏览器会话。
export function registerClaudeUsageMonitorCommand(program: Command): void {
	program
		.command("claude-usage-monitor")
		.description("Inspect local Claude Code usage monitor health. Details and controls are available in the Web UI.")
		.command("status")
		.description("Show monitor health without account or usage data")
		.option("--json", "Output JSON")
		.action(async (options: { json?: boolean }) => {
			const snapshot = await createRuntimeTrpcClient(null).claudeAccountUsageMonitor.getHealth.query();
			if (options.json) {
				printJson({ ok: true, snapshot });
				return;
			}
			process.stdout.write(`Claude Code 用量监测 ${snapshot.ready ? "就绪" : "未就绪"}\n`);
		});
}
