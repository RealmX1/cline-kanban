import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
// 原生应用注册表只用于核对工具声明。不调用工具，不读取资源，也不保存名字或账号信息。
export async function readNativeToolProfile(
	port: CodexAppServerRequestPort,
	threadId: string,
	useDefaults: boolean,
	signal?: AbortSignal,
) {
	// 只在独立的分身连接上等待工具注册，受上层时限与 Stop 共同约束，不延长父热窗。
	const deadline = AbortSignal.timeout(30000);
	const cancellation = signal ? AbortSignal.any([deadline, signal]) : deadline;
	for (;;) {
		cancellation.throwIfAborted();
		const response = await new Promise<unknown>((resolve, reject) => {
			const abort = () => reject(cancellation.reason);
			cancellation.addEventListener("abort", abort, { once: true });
			void port
				.request("mcpServerStatus/list", { threadId, limit: 2, detail: "toolsAndAuthOnly" })
				.then(resolve, reject)
				.finally(() => cancellation.removeEventListener("abort", abort));
		});
		const servers = z
			.object({
				data: z
					.array(
						z.object({
							name: z.literal("codex_apps"),
							httpOrigin: z.literal("https://chatgpt.com"),
							runtimeStatus: z.enum(["connected", "starting", "notStarted"]),
							tools: z.record(z.string(), z.unknown()),
						}),
					)
					.max(1),
				nextCursor: z.nullish(z.null()),
			})
			.safeParse(response);
		if (!servers.success) throw new Error("当前宿主存在未校准的 MCP 工具");
		if (!useDefaults && servers.data.data.length === 0) return "builtin+codex_tui";
		if (!useDefaults) throw new Error("实际应用注册与宿主配置不一致");
		const server = servers.data.data[0];
		if (!server || server.runtimeStatus !== "connected") {
			await delay(500, undefined, { signal: cancellation });
			continue;
		}
		const names = Object.keys(server.tools).sort();
		if (!names.length) throw new Error("当前宿主存在未校准的 MCP 工具");
		return `builtin+codex_tui+codex_apps/${createHash("sha256").update(JSON.stringify(names)).digest("hex")}`;
	}
}
