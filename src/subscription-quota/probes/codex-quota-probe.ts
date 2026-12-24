import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
	SubscriptionQuotaOverflowBalance,
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaResetCreditItem,
	SubscriptionQuotaWindowSnapshot,
} from "../../core/subscription-quota-contract";
import { computeSubscriptionAccountFingerprint } from "../quota-control-plane-storage";

// 适配自 orca (MIT License, Copyright (c) 2026 Lovecast Inc.) 的 Codex 只读配额探测逻辑：
// - 纯 Node/TS rollout JSONL 被动解析 + codex app-server account/rateLimits/read 只读 JSON-RPC +
//   wham/rate-limit-reset-credits 过期时间只读补全；
// - 显式剔除一切 Electron/WSL 耦合及 consumeCodexRateLimitResetCredit 写操作（f5026 红线：绝不自动消费券）；
// - F07：监听 child.stdin error 并保护写入，杜绝子进程早关管道触发 EPIPE 崩掉运行时；
// - F09：区分 RPC 省略券字段（需后端补查）与权威报告 0 张券（需清空旧券）。

const CODEX_SESSION_WINDOW_MINUTES = 300;
const CODEX_WEEKLY_WINDOW_MINUTES = 10_080;
const DEFAULT_INIT_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_BACKEND_TIMEOUT_MS = 10_000;
const CODEX_RESET_CREDITS_BACKEND_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readFiniteNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Number(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

export function parseEpochMs(value: unknown): number | null {
	const numeric = readFiniteNumber(value);
	if (numeric !== null) {
		return numeric < 10_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric);
	}
	if (typeof value === "string" && value.trim().length > 0) {
		const parsed = Date.parse(value.trim());
		return Number.isFinite(parsed) ? parsed : null;
	}
	return null;
}

function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

function mapCodexRawWindow(
	raw: Record<string, unknown> | null,
	fallbackWindowMinutes: number,
	windowId: string,
	label: string,
): SubscriptionQuotaWindowSnapshot | null {
	if (!raw) {
		return null;
	}
	const used = readFiniteNumber(raw.usedPercent ?? raw.used_percent);
	if (used === null) {
		return null;
	}
	const windowMinutes = Math.max(
		0,
		Math.round(readFiniteNumber(raw.windowDurationMins ?? raw.window_duration_mins) ?? fallbackWindowMinutes),
	);
	const clampedUsed = clampPercent(used);
	const resetsAtEpochMs = parseEpochMs(raw.resetsAt ?? raw.resets_at);
	const kind =
		windowMinutes >= 28 * 24 * 60
			? "monthly"
			: windowMinutes >= 24 * 60
				? "weekly"
				: windowMinutes >= 240 && windowMinutes <= 360
					? "session_5h"
					: "custom";
	return {
		windowId,
		label,
		kind,
		usedPercent: clampedUsed,
		remainingPercent: clampPercent(100 - clampedUsed),
		windowMinutes,
		resetsAtEpochMs,
		resetDescription: resetsAtEpochMs !== null ? new Date(resetsAtEpochMs).toISOString() : null,
	};
}

function classifyCodexDualWindows(
	primaryRaw: Record<string, unknown> | null,
	secondaryRaw: Record<string, unknown> | null,
): { topWindow: SubscriptionQuotaWindowSnapshot | null; secondaryWindow: SubscriptionQuotaWindowSnapshot | null } {
	const candidates = [
		mapCodexRawWindow(primaryRaw, CODEX_SESSION_WINDOW_MINUTES, "codex-primary", "Primary"),
		mapCodexRawWindow(secondaryRaw, CODEX_WEEKLY_WINDOW_MINUTES, "codex-secondary", "Secondary"),
	].filter((entry): entry is SubscriptionQuotaWindowSnapshot => entry !== null);

	if (candidates.length === 0) {
		return { topWindow: null, secondaryWindow: null };
	}

	let topWindow: SubscriptionQuotaWindowSnapshot | null = null;
	let secondaryWindow: SubscriptionQuotaWindowSnapshot | null = null;

	for (const candidate of candidates) {
		if (candidate.windowMinutes >= 24 * 60) {
			if (!topWindow || candidate.windowMinutes > topWindow.windowMinutes) {
				topWindow = { ...candidate, windowId: "codex-weekly", label: "Weekly Limit", kind: "weekly" };
			}
		} else {
			if (!secondaryWindow || candidate.windowMinutes < secondaryWindow.windowMinutes) {
				secondaryWindow = {
					...candidate,
					windowId: "codex-5h",
					label: "5h Session Window",
					kind: "session_5h",
				};
			}
		}
	}

	if (!topWindow && candidates.length === 2) {
		const second = candidates[1];
		const first = candidates[0];
		if (second && first) {
			topWindow = { ...second, windowId: "codex-weekly", label: "Weekly Limit", kind: "weekly" };
			secondaryWindow = { ...first, windowId: "codex-5h", label: "5h Session Window", kind: "session_5h" };
		}
	}

	return { topWindow, secondaryWindow };
}

function mapCodexOverflowCredits(rawCredits: unknown): SubscriptionQuotaOverflowBalance | null {
	const record = asRecord(rawCredits);
	if (!record) {
		return null;
	}
	const balance = readFiniteNumber(record.balance);
	const unlimited = record.unlimited === true;
	const hasCredits = record.hasCredits === true || record.has_credits === true;
	if (balance === null && !unlimited) {
		return null;
	}
	return {
		unit: "credits",
		enabled: hasCredits || unlimited || (balance !== null && balance > 0),
		disabledReason: null,
		resetsAtEpochMs: null,
		balance: balance ?? 0,
		unlimited,
	};
}

export function mapCodexResetCreditsList(raw: unknown): SubscriptionQuotaResetCreditItem[] {
	const record = asRecord(raw);
	if (!record) {
		return [];
	}
	const creditsArray = Array.isArray(record.credits) ? record.credits : null;
	if (creditsArray && creditsArray.length > 0) {
		// R4：构建与数组顺序无关的稳定 creditId，防止上游返回顺序抖动导致重复通知。
		const parsedItems = creditsArray.map((entry) => {
			const item = asRecord(entry);
			const explicitId =
				typeof item?.id === "string" && item.id.trim().length > 0
					? item.id.trim()
					: typeof item?.credit_id === "string" && item.credit_id.trim().length > 0
						? item.credit_id.trim()
						: typeof item?.creditId === "string" && item.creditId.trim().length > 0
							? item.creditId.trim()
							: null;
			const status = typeof item?.status === "string" ? item.status.toLowerCase() : "unknown";
			const expiresAtEpochMs = parseEpochMs(item?.expiresAt ?? item?.expires_at);
			const grantedAtEpochMs = parseEpochMs(item?.grantedAt ?? item?.granted_at);
			return { explicitId, status, expiresAtEpochMs, grantedAtEpochMs };
		});
		parsedItems.sort(
			(a, b) =>
				(a.expiresAtEpochMs ?? Number.POSITIVE_INFINITY) - (b.expiresAtEpochMs ?? Number.POSITIVE_INFINITY) ||
				(a.grantedAtEpochMs ?? Number.POSITIVE_INFINITY) - (b.grantedAtEpochMs ?? Number.POSITIVE_INFINITY) ||
				a.status.localeCompare(b.status),
		);
		const seenBaseIdCounts = new Map<string, number>();
		return parsedItems.map((entry) => {
			const baseId =
				entry.explicitId ??
				`codex-reset-credit:${entry.grantedAtEpochMs ?? "na"}:${entry.expiresAtEpochMs ?? "unknown"}:full_reset:both`;
			const occurrence = (seenBaseIdCounts.get(baseId) ?? 0) + 1;
			seenBaseIdCounts.set(baseId, occurrence);
			const creditId = occurrence === 1 ? baseId : `${baseId}#${occurrence}`;
			return {
				creditId,
				kind: "full_reset",
				scope: "both",
				status: entry.status,
				expiresAtEpochMs: entry.expiresAtEpochMs,
				grantedAtEpochMs: entry.grantedAtEpochMs,
				remainingMs: null,
				urgencyTier: "normal",
				redeemableByHumanOnly: true,
			};
		});
	}

	const availableCount = readFiniteNumber(record.availableCount ?? record.available_count);
	if (availableCount === null || availableCount <= 0) {
		return [];
	}
	const nextExpiresAt = parseEpochMs(record.nextExpiresAt ?? record.next_expires_at);
	const count = Math.min(10, Math.floor(availableCount));
	return Array.from({ length: count }, (_, index) => ({
		creditId: `codex-reset-credit-slot-${index + 1}`,
		kind: "full_reset" as const,
		scope: "both" as const,
		status: "available",
		expiresAtEpochMs: index === 0 ? nextExpiresAt : null,
		grantedAtEpochMs: null,
		remainingMs: null,
		urgencyTier: "normal" as const,
		redeemableByHumanOnly: true as const,
	}));
}

function hasCompleteResetCreditExpiries(
	credits: readonly SubscriptionQuotaResetCreditItem[],
	authoritativelyReported: boolean,
): boolean {
	// F09：若 RPC 根本未返回 rateLimitResetCredits 字段，绝不视为“已知 0 张”，须尝试后端只读补查！
	if (!authoritativelyReported) {
		return false;
	}
	const available = credits.filter((credit) => credit.status === "available");
	if (available.length === 0) {
		return true;
	}
	return available.some((credit) => credit.expiresAtEpochMs !== null);
}

/**
 * F13：根据 rollout 文件路径反向定位所属的 CODEX_HOME 目录（存在 auth.json 的父目录），
 * 防止多账号切换或独立存储目录的 rollout 串归默认账号。
 */
export function resolveCodexHomePathFromRolloutPath(rolloutPath: string | null | undefined): string | undefined {
	if (!rolloutPath) {
		return undefined;
	}
	let current = dirname(resolve(rolloutPath));
	for (let depth = 0; depth < 8; depth += 1) {
		if (existsSync(join(current, "auth.json"))) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) {
			break;
		}
		current = parent;
	}
	return undefined;
}

export function resolveCodexAccountIdentity(codexHomePath?: string): {
	accountFingerprint: string;
	credentialsUpdatedAtEpochMs?: number;
	accessToken: string | null;
	accountIdHeader: string | null;
	hasValidLocalCredentials: boolean;
} {
	const effectiveHome = codexHomePath ?? process.env.CODEX_HOME?.trim() ?? join(homedir(), ".codex");
	const authPath = join(effectiveHome, "auth.json");
	if (!existsSync(authPath)) {
		return {
			accountFingerprint: computeSubscriptionAccountFingerprint("codex", `local:${effectiveHome}`),
			accessToken: null,
			accountIdHeader: null,
			hasValidLocalCredentials: false,
		};
	}
	try {
		const raw = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
		const credentialsUpdatedAtEpochMs = statSync(authPath).mtimeMs;
		const tokens = asRecord(raw.tokens);
		const accountId =
			(typeof tokens?.account_id === "string" && tokens.account_id.trim()) ||
			(typeof raw.account_id === "string" && raw.account_id.trim()) ||
			null;
		const accessToken =
			(typeof tokens?.access_token === "string" && tokens.access_token.trim()) ||
			(typeof raw.access_token === "string" && raw.access_token.trim()) ||
			null;
		const canonical = accountId ? `account:${accountId}` : `home:${effectiveHome}`;
		return {
			accountFingerprint: computeSubscriptionAccountFingerprint("codex", canonical),
			credentialsUpdatedAtEpochMs,
			accessToken,
			accountIdHeader: accountId,
			hasValidLocalCredentials: Boolean(accessToken),
		};
	} catch {
		return {
			accountFingerprint: computeSubscriptionAccountFingerprint("codex", `local:${effectiveHome}`),
			accessToken: null,
			accountIdHeader: null,
			hasValidLocalCredentials: false,
		};
	}
}

export function parseCodexRolloutRateLimitsPayload(input: {
	rateLimitsPayload: unknown;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const record = asRecord(input.rateLimitsPayload);
	if (!record) {
		return null;
	}
	const { topWindow, secondaryWindow } = classifyCodexDualWindows(
		asRecord(record.primary),
		asRecord(record.secondary),
	);
	if (!topWindow && !secondaryWindow) {
		return null;
	}
	const rawCreditsField = record.rate_limit_reset_credits ?? record.rateLimitResetCredits;
	const planTierLabel =
		typeof record.plan_type === "string"
			? record.plan_type
			: typeof record.planType === "string"
				? record.planType
				: null;
	return {
		providerId: "codex",
		accountFingerprint: input.accountFingerprint,
		planTierLabel,
		sampledAtEpochMs: input.sampledAtEpochMs,
		sourceKind: "passive_transcript",
		samplingInstanceId: input.samplingInstanceId,
		isPartialSnapshot: true,
		pools: [
			{
				poolId: "default",
				poolLabel: "Codex Subscription",
				topWindow,
				secondaryWindow,
				intermediateWindows: [],
				resetCredits: mapCodexResetCreditsList(rawCreditsField),
				resetCreditsAuthoritativelyReported: rawCreditsField !== undefined && rawCreditsField !== null,
				overflowBalance: mapCodexOverflowCredits(record.credits),
				status: "ok",
				error: null,
				failureKind: null,
				retryAtEpochMs: null,
				sampledAtEpochMs: input.sampledAtEpochMs,
			},
		],
	};
}

export function parseCodexRpcRateLimitsResponse(input: {
	rpcResult: unknown;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const resultRecord = asRecord(input.rpcResult);
	if (!resultRecord) {
		return null;
	}
	const rateLimits = asRecord(resultRecord.rateLimits ?? resultRecord.rate_limits) ?? resultRecord;
	const { topWindow, secondaryWindow } = classifyCodexDualWindows(
		asRecord(rateLimits.primary),
		asRecord(rateLimits.secondary),
	);
	const rawCreditsField =
		resultRecord.rateLimitResetCredits ??
		resultRecord.rate_limit_reset_credits ??
		rateLimits.rateLimitResetCredits ??
		rateLimits.rate_limit_reset_credits;
	const resetCreditsAuthoritativelyReported = rawCreditsField !== undefined && rawCreditsField !== null;
	const resetCredits = mapCodexResetCreditsList(rawCreditsField);
	if (!topWindow && !secondaryWindow && resetCredits.length === 0) {
		return null;
	}
	const planTierLabel =
		typeof rateLimits.planType === "string"
			? rateLimits.planType
			: typeof rateLimits.plan_type === "string"
				? rateLimits.plan_type
				: null;
	return {
		providerId: "codex",
		accountFingerprint: input.accountFingerprint,
		planTierLabel,
		sampledAtEpochMs: input.sampledAtEpochMs,
		sourceKind: "active_rpc",
		samplingInstanceId: input.samplingInstanceId,
		pools: [
			{
				poolId: "default",
				poolLabel: "Codex Subscription",
				topWindow,
				secondaryWindow,
				intermediateWindows: [],
				resetCredits,
				resetCreditsAuthoritativelyReported,
				overflowBalance: mapCodexOverflowCredits(rateLimits.credits),
				status: "ok",
				error: null,
				failureKind: null,
				retryAtEpochMs: null,
			},
		],
	};
}

export async function supplementCodexResetCreditsReadOnly(input: {
	observation: SubscriptionQuotaRawAccountObservation;
	accessToken: string | null;
	accountIdHeader: string | null;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}): Promise<SubscriptionQuotaRawAccountObservation> {
	const pool = input.observation.pools[0];
	if (
		!pool ||
		!input.accessToken ||
		hasCompleteResetCreditExpiries(pool.resetCredits, pool.resetCreditsAuthoritativelyReported === true)
	) {
		return input.observation;
	}
	const fetchFn = input.fetchImpl ?? fetch;
	const timeoutSignal = AbortSignal.timeout(DEFAULT_BACKEND_TIMEOUT_MS);
	const combinedSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
	try {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${input.accessToken}`,
			Accept: "application/json",
		};
		if (input.accountIdHeader) {
			headers["ChatGPT-Account-Id"] = input.accountIdHeader;
		}
		const response = await fetchFn(CODEX_RESET_CREDITS_BACKEND_URL, {
			method: "GET",
			headers,
			signal: combinedSignal,
		});
		if (!response.ok) {
			return input.observation;
		}
		const payload = (await response.json()) as unknown;
		const payloadRecord = asRecord(payload);
		if (!payloadRecord) {
			return input.observation;
		}
		const supplemented = mapCodexResetCreditsList(payloadRecord);
		return {
			...input.observation,
			pools: [
				{
					...pool,
					resetCredits: supplemented,
					resetCreditsAuthoritativelyReported: true,
				},
				...input.observation.pools.slice(1),
			],
		};
	} catch {
		return input.observation;
	}
}

export interface ProbeCodexQuotaOptions {
	onRateLimits?: (sample: {
		accountFingerprint: string;
		payload: unknown;
		sampledAtEpochMs: number;
		credentialsAtStart?: number;
		transportFailed: boolean;
	}) => void;
	codexBinary?: string;
	codexArgs?: readonly string[];
	codexHomePath?: string;
	samplingInstanceId: string;
	now?: () => number;
	initTimeoutMs?: number;
	rpcTimeoutMs?: number;
	fetchImpl?: typeof fetch;
	signal?: AbortSignal;
}

export async function probeCodexQuotaViaAppServer(
	options: ProbeCodexQuotaOptions,
): Promise<SubscriptionQuotaRawAccountObservation> {
	const now = options.now ?? Date.now;
	const identity = resolveCodexAccountIdentity(options.codexHomePath);
	const codexBinary = options.codexBinary ?? "codex";
	const codexArgs = options.codexArgs ?? ["app-server", "--stdio"];
	const initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
	const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

	const env: NodeJS.ProcessEnv = { ...process.env };
	if (options.codexHomePath) {
		env.CODEX_HOME = options.codexHomePath;
	}

	const rpcResult = await new Promise<{ ok: true; result: unknown } | { ok: false; error: string }>(
		(resolvePromise) => {
			if (options.signal?.aborted) {
				resolvePromise({ ok: false, error: "Codex quota probe aborted." });
				return;
			}
			let settled = false;
			let stdoutBuffer = "";
			let stderrBuffer = "";
			let initializeId = 0;
			let rateLimitsId = 0;
			let timer: ReturnType<typeof setTimeout> | null = null;

			const child = spawn(codexBinary, [...codexArgs], {
				stdio: ["pipe", "pipe", "pipe"],
				env,
			});

			const finish = (outcome: { ok: true; result: unknown } | { ok: false; error: string }): void => {
				if (settled) {
					return;
				}
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				options.signal?.removeEventListener("abort", onAbort);
				try {
					child.kill("SIGTERM");
					setTimeout(() => {
						try {
							if (!child.killed) {
								child.kill("SIGKILL");
							}
						} catch {
							// ignore
						}
					}, 1_000).unref();
				} catch {
					// ignore
				}
				resolvePromise(outcome);
			};

			const onAbort = (): void => {
				finish({ ok: false, error: "Codex quota probe aborted." });
			};

			options.signal?.addEventListener("abort", onAbort, { once: true });

			// F07：捕获 stdin 异步写入错误（如子进程提前关闭管道引发 EPIPE），严禁触发全局 uncaughtException 杀掉运行时！
			child.stdin.on("error", (error: Error) => {
				finish({ ok: false, error: `Codex app-server stdin error: ${error.message}` });
			});

			const safeWriteLine = (line: string): boolean => {
				if (settled || child.stdin.destroyed || !child.stdin.writable) {
					finish({ ok: false, error: "Codex app-server stdin is not writable." });
					return false;
				}
				try {
					child.stdin.write(line);
					return true;
				} catch (error) {
					finish({
						ok: false,
						error: `Codex app-server stdin write failed: ${error instanceof Error ? error.message : String(error)}`,
					});
					return false;
				}
			};

			const armTimeout = (ms: number, label: string): void => {
				if (timer) {
					clearTimeout(timer);
				}
				timer = setTimeout(() => {
					finish({ ok: false, error: `Codex app-server ${label} timed out after ${ms}ms.` });
				}, ms);
				timer.unref();
			};

			const sendJsonRpc = (id: number, method: string, params: Record<string, unknown>): boolean =>
				safeWriteLine(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);

			armTimeout(initTimeoutMs, "initialize");
			initializeId = 1;
			sendJsonRpc(initializeId, "initialize", {
				clientInfo: { name: "cline-kanban-quota-observer", version: "1.0.0" },
			});

			child.stdout.on("data", (chunk: Buffer) => {
				stdoutBuffer += chunk.toString("utf8");
				const lines = stdoutBuffer.split("\n");
				stdoutBuffer = lines.pop() ?? "";
				for (const line of lines) {
					const trimmed = line.trim();
					if (!trimmed) {
						continue;
					}
					let message: Record<string, unknown> | null = null;
					try {
						message = asRecord(JSON.parse(trimmed));
					} catch {
						continue;
					}
					if (!message) {
						continue;
					}
					const id = readFiniteNumber(message.id);
					if (id === initializeId) {
						if (message.error) {
							finish({ ok: false, error: JSON.stringify(message.error) });
							return;
						}
						if (!safeWriteLine(`${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`)) {
							return;
						}
						rateLimitsId = 2;
						armTimeout(rpcTimeoutMs, "account/rateLimits/read");
						sendJsonRpc(rateLimitsId, "account/rateLimits/read", {});
					} else if (id === rateLimitsId) {
						if (message.error) {
							finish({ ok: false, error: JSON.stringify(message.error) });
							return;
						}
						finish({ ok: true, result: message.result });
						return;
					}
				}
			});

			child.stderr.on("data", (chunk: Buffer) => {
				stderrBuffer += chunk.toString("utf8");
				if (stderrBuffer.length > 8_192) {
					stderrBuffer = stderrBuffer.slice(-8_192);
				}
			});

			child.on("error", (error) => {
				finish({ ok: false, error: error.message });
			});

			child.on("close", (code) => {
				if (!settled) {
					finish({
						ok: false,
						error: `Codex app-server exited before responding (code=${code ?? "null"}): ${stderrBuffer.trim()}`,
					});
				}
			});
		},
	);

	const sampledAtEpochMs = now();
	options.onRateLimits?.({
		accountFingerprint: identity.accountFingerprint,
		credentialsAtStart: identity.credentialsUpdatedAtEpochMs,
		transportFailed: !rpcResult.ok,
		payload: rpcResult.ok ? rpcResult.result : null,
		sampledAtEpochMs,
	});
	if (!rpcResult.ok) {
		const isCliMissing = /ENOENT|not found/i.test(rpcResult.error);
		return {
			providerId: "codex",
			accountFingerprint: identity.accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs,
			sourceKind: "active_rpc",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: isCliMissing ? "unavailable" : "error",
					error: rpcResult.error,
					failureKind: isCliMissing ? "cli_unavailable" : "usage_unavailable",
					retryAtEpochMs: null,
				},
			],
		};
	}

	const parsed = parseCodexRpcRateLimitsResponse({
		rpcResult: rpcResult.result,
		sampledAtEpochMs,
		samplingInstanceId: options.samplingInstanceId,
		accountFingerprint: identity.accountFingerprint,
	});
	if (!parsed) {
		return {
			providerId: "codex",
			accountFingerprint: identity.accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs,
			sourceKind: "active_rpc",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Codex Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "error",
					error: "Codex account/rateLimits/read 返回中不包含有效窗口数据。",
					failureKind: "parse",
					retryAtEpochMs: null,
				},
			],
		};
	}

	return supplementCodexResetCreditsReadOnly({
		observation: parsed,
		accessToken: identity.accessToken,
		accountIdHeader: identity.accountIdHeader,
		fetchImpl: options.fetchImpl,
		signal: options.signal,
	});
}
