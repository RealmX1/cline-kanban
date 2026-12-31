import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CodexAppServerControlSocketRequestError } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
import { HotForkRejection, ParentNotReadyError } from "./rejection";
// 原生应用注册表只用于核对工具声明。不调用工具，不读取资源，也不保存名字或账号信息。
export async function readNativeToolProfile(
	port: CodexAppServerRequestPort,
	threadId: string,
	useDefaults: boolean,
	signal?: AbortSignal,
	parentCacheExpiresAt?: number,
) {
	// 父来源扫描只取一次状态，交给调用方在后续扫描重试。子分身另有受 Stop 和热窗限制的独立等待。
	const observing = parentCacheExpiresAt !== undefined;
	signal?.throwIfAborted();
	if (observing && !Number.isFinite(parentCacheExpiresAt)) throw new HotForkRejection("cache_expired");
	// 已经返回 starting 不在原地等。未回复的单次状态请求可以限定在热窗内继续，
	// 让调用方先交还扫表线程。临界点前后仍给同样的短时限以读取已就绪元数据。
	const timeoutMs =
		parentCacheExpiresAt === undefined
			? 30000
			: Math.max(1000, Math.min(4000, Math.ceil(parentCacheExpiresAt - Date.now())));
	const deadline = AbortSignal.timeout(timeoutMs);
	function unavailable() {
		if (signal?.aborted) return signal.reason;
		if (parentCacheExpiresAt !== undefined && parentCacheExpiresAt <= Date.now())
			return new HotForkRejection("cache_expired");
		return observing
			? new ParentNotReadyError("父工具目录查询未就绪，未提交分身请求")
			: new HotForkRejection("tool_profile_timeout");
	}
	const cancellation = signal ? AbortSignal.any([deadline, signal]) : deadline;
	let waitMs = 250;
	for (;;) {
		if (cancellation.aborted) throw unavailable();
		const response = await new Promise<unknown>((resolve, reject) => {
			const abort = () => reject(unavailable());
			cancellation.addEventListener("abort", abort, { once: true });
			void port
				.request("mcpServerStatus/list", { threadId, limit: 2, detail: "toolsAndAuthOnly" })
				.then(resolve, (error: unknown) => {
					if (error instanceof CodexAppServerControlSocketRequestError && error.outcome === "request_timeout")
						reject(unavailable());
					else reject(error);
				})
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
		if (!servers.success) throw HotForkRejection.withMessage("tools_not_measured", "当前宿主存在未校准的 MCP 工具");
		if (!useDefaults && servers.data.data.length === 0) return { tools: "builtin+codex_tui", declaration: undefined };
		if (!useDefaults) throw HotForkRejection.withMessage("tool_profile_changed", "实际应用注册与宿主配置不一致");
		const server = servers.data.data[0];
		if (!server || server.runtimeStatus === "notStarted")
			throw HotForkRejection.withMessage("tool_profile_changed", "实际应用注册与宿主配置不一致");
		if (server.runtimeStatus === "starting") {
			if (observing) throw unavailable();
			try {
				await delay(waitMs, undefined, { signal: cancellation });
			} catch (error) {
				if (cancellation.aborted) throw unavailable();
				throw error;
			}
			waitMs = Math.min(2000, waitMs * 2);
			continue;
		}
		const names = Object.keys(server.tools).sort();
		if (!names.length) throw HotForkRejection.withMessage("tools_not_measured", "当前宿主存在未校准的 MCP 工具");
		// 传输顺序不参与相等比较。声明包含说明、参数和约束，仅用摘要做父子比对。
		const encoded = JSON.stringify(server.tools, (_key, item: unknown) =>
			item && typeof item === "object" && !Array.isArray(item)
				? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
				: item,
		);
		return {
			tools: `builtin+codex_tui+codex_apps/${createHash("sha256").update(JSON.stringify(names)).digest("hex")}`,
			declaration: createHash("sha256").update(encoded).digest("hex"),
		};
	}
}

// 仅保留近期宿主的声明摘要与首次看见该声明的时间。不能用目录就绪前的历史小请求估算新目录。
const catalogs = new Map<string, { fingerprint: string; since: number }>();
export function observedCatalogUpper(
	owner: string,
	fingerprint: string,
	previous: { at: number; input: number } | undefined,
	observedAt: number,
) {
	const seen = catalogs.get(owner);
	const current =
		seen?.fingerprint === fingerprint && seen.since <= observedAt ? seen : { fingerprint, since: observedAt };
	catalogs.delete(owner);
	catalogs.set(owner, current);
	if (catalogs.size > 128) {
		const oldest = catalogs.keys().next().value;
		if (oldest !== undefined) catalogs.delete(oldest);
	}
	if (previous && previous.at > current.since && previous.at <= observedAt) return previous.input;
	return undefined;
}
