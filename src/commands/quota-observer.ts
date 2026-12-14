import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import type { Command } from "commander";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import {
	KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME,
	KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME,
} from "../core/quota-blind-environment-scrubbing";
import { buildKanbanRuntimeUrl, getRuntimeFetch } from "../core/runtime-endpoint";
import { KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME } from "../core/subscription-quota-contract";
import { SubscriptionQuotaControlPlaneStorage } from "../subscription-quota/quota-control-plane-storage";
import { readQuotaObserverTokenFromFile } from "../subscription-quota/quota-observer-capability-token";
import type { RuntimeAppRouter } from "../trpc/app-router";

// 面向授权编排器的隐藏最小权限命令：`kanban quota-observer advisory`（严格门控只读）
// 与 `kanban quota-observer ingest-claude-statusline`（单向窄写）。
// F01：绝不向观测令牌开放原始诊断、设置修改或 Webhook 管理（这些仅限已验证的 Kanban Web UI 人类操作者）。

const WORKING_AGENT_ENV_MARKERS: readonly string[] = [
	"KANBAN_TASK_ID",
	"CLINE_KANBAN_TASK_ID",
	"KANBAN_ATTEMPT_ID",
	"KANBAN_TASK_CONVERSATION_SESSION_ID",
	"CLAUDE_CODE_SESSION_ID",
	"CODEX_THREAD_ID",
	"CURSOR_CONVERSATION_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
];

function isInvokedInsideWorkingAgentEnvironment(): boolean {
	return WORKING_AGENT_ENV_MARKERS.some((key) => {
		const val = process.env[key];
		return typeof val === "string" && val.trim().length > 0;
	});
}

function resolveObserverCapabilityToken(explicitTokenFile?: string): string {
	const explicitPath = explicitTokenFile?.trim() || process.env[KANBAN_QUOTA_OBSERVER_TOKEN_FILE_ENV_NAME]?.trim();
	const directEnvToken = process.env[KANBAN_QUOTA_OBSERVER_TOKEN_ENV_NAME]?.trim();

	if (isInvokedInsideWorkingAgentEnvironment() && !explicitPath && !directEnvToken) {
		throw new Error(
			"Quota-Blind 防线：检测到 Working Agent 会话环境，禁止直接读取订阅配额控制面。仅授权编排侧可凭独立能力令牌访问。",
		);
	}

	if (directEnvToken) {
		return directEnvToken;
	}
	const storage = new SubscriptionQuotaControlPlaneStorage();
	const filePath = explicitPath || storage.observerTokenFilePath();
	const token = readQuotaObserverTokenFromFile(filePath);
	if (!token) {
		throw new Error(
			`找不到有效的订阅配额观测能力令牌文件：${filePath}（请确认 Kanban 运行时已启动且具备访问权限）。`,
		);
	}
	return token;
}

function createQuotaObserverTrpcClient(observerToken: string | null) {
	return createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			httpBatchLink({
				url: buildKanbanRuntimeUrl("/api/trpc"),
				headers: () => ({
					...(observerToken ? { [KANBAN_QUOTA_OBSERVER_CAPABILITY_TOKEN_HEADER_NAME]: observerToken } : {}),
					[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]:
						encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
							collectKanbanCliInvocationEnvironmentActorClaims({
								environment: process.env,
								invokingKanbanCliCodeVersion: "quota-observer",
								invokingProcessWorkingDirectory: process.cwd(),
							}),
						),
				}),
				fetch: async (url, options) => {
					const runtimeFetch = await getRuntimeFetch();
					return runtimeFetch(url, options);
				},
			}),
		],
	});
}

async function readAllStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
	}
	return Buffer.concat(chunks).toString("utf8");
}

export function registerQuotaObserverCommand(program: Command): void {
	const cmd = program
		.command("quota-observer", { hidden: true })
		.description("Authorized orchestrator read-only gated subscription quota advisory interface.");

	cmd.command("advisory")
		.description("Fetch gated subscription quota advisory (returns suppressed shells unless threshold triggers).")
		.option("--token-file <path>", "Path to the runtime-issued quota observer capability token file.")
		.action(async (options: { tokenFile?: string }) => {
			try {
				const token = resolveObserverCapabilityToken(options.tokenFile);
				const client = createQuotaObserverTrpcClient(token);
				const snapshot = await client.subscriptionQuota.getGatedForecast.query();
				process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
			} catch (error) {
				process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
				process.exitCode = 1;
			}
		});

	// 供 Claude Code statusline 脚本单向写入（零输出敏感配额，不返回读快照）。
	cmd.command("ingest-claude-statusline")
		.description("Write-only ingest of Claude Code statusline stdin JSON rate_limits.")
		.option("--config-dir <path>", "Claude config directory owning this statusline event.")
		.action(async (options: { configDir?: string }) => {
			try {
				const raw = await readAllStdinText();
				if (!raw.trim()) {
					return;
				}
				const parsed = JSON.parse(raw) as Record<string, unknown>;
				const rateLimits = parsed.rate_limits as Record<string, unknown> | undefined;
				if (!rateLimits || typeof rateLimits !== "object") {
					return;
				}
				const fiveHour = rateLimits.five_hour as Record<string, unknown> | undefined;
				const sevenDay = rateLimits.seven_day as Record<string, unknown> | undefined;
				const toEpochMs = (value: unknown): number | null => {
					if (typeof value === "number" && Number.isFinite(value)) {
						return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
					}
					if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
						return Date.parse(value);
					}
					return null;
				};
				const client = createQuotaObserverTrpcClient(null);
				await client.subscriptionQuota.ingestClaudeStatusLineRateLimits.mutate({
					configDir: options.configDir ?? null,
					fiveHour:
						fiveHour && typeof fiveHour.used_percentage === "number"
							? {
									usedPercentage: fiveHour.used_percentage,
									resetsAtEpochMs: toEpochMs(fiveHour.resets_at),
								}
							: null,
					sevenDay:
						sevenDay && typeof sevenDay.used_percentage === "number"
							? {
									usedPercentage: sevenDay.used_percentage,
									resetsAtEpochMs: toEpochMs(sevenDay.resets_at),
								}
							: null,
				});
			} catch {
				// statusline 旁路采样静默失败，绝不干扰终端渲染。
			}
		});
}
