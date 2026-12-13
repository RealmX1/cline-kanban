import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type {
	SubscriptionQuotaRawAccountObservation,
	SubscriptionQuotaRawPoolObservation,
	SubscriptionQuotaWindowSnapshot,
} from "../../core/subscription-quota-contract";
import { computeSubscriptionAccountFingerprint } from "../quota-control-plane-storage";

// 适配自 orca (MIT License, Copyright (c) 2026 Lovecast Inc.) 的 Antigravity (agy) 多模型池解析与安全护栏：
// 1. 优先调用本机已核实的专用无副作用子命令 `agy usage --json`（兼容 print-mode `command.data.groups` 与直接 JSON 输出）；
// 2. 完整保留多模型池（如 "Gemini Models" / "Claude and GPT models"），按池独立建模供门槛引擎逐池计算 rho；
// 3. 严格过滤 `disabled === true` 的桶（避免将未启用的 5h 桶误判为 0% 已用）；
// 4. 保留进程级 `usageCommandUnsupported` 熔断锁存：若旧版 agy 将探针误作计费模型回合，立即熔断不再重试。

const AGY_USAGE_TIMEOUT_MS = 12_000;
const WEEKLY_WINDOW_MINUTES = 10_080;
const SESSION_WINDOW_MINUTES = 300;
const MAX_AGY_STDOUT_BYTES = 2 * 1024 * 1024;

function runAgySubprocessWithAbortCleanup(
	binary: string,
	args: readonly string[],
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Antigravity quota probe aborted."));
			return;
		}
		let settled = false;
		let stdout = "";
		let stderr = "";
		const child = spawn(binary, [...args], {
			stdio: ["ignore", "pipe", "pipe"],
			env: process.env,
		});

		const finish = (outcome: { ok: true; stdout: string; stderr: string } | { ok: false; error: Error }): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (outcome.ok) {
				resolve({ stdout: outcome.stdout, stderr: outcome.stderr });
			} else {
				reject(outcome.error);
			}
		};

		const terminateChild = (reason: string): void => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			const killTimer = setTimeout(() => {
				try {
					if (!child.killed) {
						child.kill("SIGKILL");
					}
				} catch {
					// ignore
				}
				finish({ ok: false, error: new Error(reason) });
			}, 300);
			killTimer.unref();
			child.once("close", () => {
				clearTimeout(killTimer);
				finish({ ok: false, error: new Error(reason) });
			});
		};

		const onAbort = (): void => {
			terminateChild("Antigravity quota probe aborted.");
		};
		signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			terminateChild(`Antigravity quota probe timed out after ${timeoutMs}ms.`);
		}, timeoutMs);
		timer.unref();

		child.stdout.on("data", (chunk: Buffer) => {
			if (stdout.length < MAX_AGY_STDOUT_BYTES) {
				stdout += chunk.toString("utf8");
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 16_384) {
				stderr += chunk.toString("utf8");
			}
		});
		child.on("error", (error) => {
			finish({ ok: false, error });
		});
		child.on("close", (code) => {
			if (code === 0) {
				finish({ ok: true, stdout, stderr });
			} else {
				finish({
					ok: false,
					error: new Error(`agy usage exited with code ${code ?? "null"}: ${stderr.trim()}`),
				});
			}
		});
	});
}

let antigravityUsageUnsupportedLatched = false;

export function resetAntigravityUsageUnsupportedLatchForTests(): void {
	antigravityUsageUnsupportedLatched = false;
}

/**
 * F12：统一计算本机 Antigravity 账号指纹（探针与多设备选主共用同一真源），
 * 优先从 ~/.gemini/antigravity-cli/auth.json 或 oauth 缓存提取权威账号邮箱/ID，缺省时统一哈希。
 */
export function resolveAntigravityAccountIdentity(): {
	accountFingerprint: string;
	hasLocalAccountFile: boolean;
} {
	const candidatePaths = [
		join(homedir(), ".gemini", "antigravity-cli", "auth.json"),
		join(homedir(), ".gemini", "antigravity-cli", "settings.json"),
		join(homedir(), ".gemini", "oauth_creds.json"),
	];
	let foundReadableCredentialFile = false;
	for (const candidatePath of candidatePaths) {
		if (!existsSync(candidatePath)) {
			continue;
		}
		try {
			const raw = JSON.parse(readFileSync(candidatePath, "utf8")) as Record<string, unknown>;
			if (typeof raw === "object" && raw !== null && Object.keys(raw).length > 0) {
				foundReadableCredentialFile = true;
			}
			// R14：统一归一化邮箱字段（email / accountEmail / account_email / userEmail）和账号 ID 字段，
			// 杜绝同一账号因字段名不同在跨设备间产生不同指纹。
			for (const emailField of ["email", "accountEmail", "account_email", "userEmail"]) {
				if (typeof raw[emailField] === "string" && raw[emailField].trim().length > 0) {
					return {
						accountFingerprint: computeSubscriptionAccountFingerprint(
							"antigravity",
							`email:${raw[emailField].trim().toLowerCase()}`,
						),
						hasLocalAccountFile: true,
					};
				}
			}
			const account = asRecord(raw.account) ?? asRecord(raw.user);
			if (typeof account?.email === "string" && account.email.trim().length > 0) {
				return {
					accountFingerprint: computeSubscriptionAccountFingerprint(
						"antigravity",
						`email:${account.email.trim().toLowerCase()}`,
					),
					hasLocalAccountFile: true,
				};
			}
			for (const idField of ["accountId", "account_id"]) {
				if (typeof raw[idField] === "string" && raw[idField].trim().length > 0) {
					return {
						accountFingerprint: computeSubscriptionAccountFingerprint(
							"antigravity",
							`account-id:${raw[idField].trim().toLowerCase()}`,
						),
						hasLocalAccountFile: true,
					};
				}
			}
		} catch {
			// continue checking next candidate
		}
	}
	// R14：无法识别具体账号时，绑定主机名 + home 目录，防止不同设备的匿名账号撞成同一指纹互相压制轮询；
	// 且空目录不视为持有有效本地账号文件。
	return {
		accountFingerprint: computeSubscriptionAccountFingerprint(
			"antigravity",
			`unidentified-local:${hostname()}:${homedir()}`,
		),
		hasLocalAccountFile: foundReadableCredentialFile,
	};
}

export function computeAntigravityAccountFingerprint(): string {
	return resolveAntigravityAccountIdentity().accountFingerprint;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseIsoEpochMs(value: unknown): number | null {
	const text = readString(value);
	if (!text) {
		return null;
	}
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : null;
}

function slugifyPoolId(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/gu, "-")
			.replace(/^-+|-+$/gu, "")
			.slice(0, 48) || "default"
	);
}

function extractGroupsArray(value: unknown): unknown[] | null {
	const root = asRecord(value);
	if (!root) {
		return null;
	}
	// 形态 A：`agy usage --json` 直接返回 `{ groups: [...] }` 或 `{ data: { groups: [...] } }`
	if (Array.isArray(root.groups)) {
		return root.groups;
	}
	const directData = asRecord(root.data);
	if (Array.isArray(directData?.groups)) {
		return directData.groups;
	}
	// 形态 B：`agy -p "/usage" --output-format json` 返回 `{ status: "SUCCESS", command: { name: "usage", data: { groups: [...] } } }`
	if (readString(root.status) === "SUCCESS") {
		const command = asRecord(root.command);
		if (readString(command?.name) === "usage") {
			const cmdData = asRecord(command?.data);
			if (Array.isArray(cmdData?.groups)) {
				return cmdData.groups;
			}
		}
	}
	return null;
}

export function doesAntigravityStdoutIndicateBillableModelTurn(stdout: string): boolean {
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) {
			continue;
		}
		try {
			const parsed = asRecord(JSON.parse(trimmed));
			if (!parsed) {
				continue;
			}
			// 若返回了 model/planner 回合却没有 command.name === "usage" 或 groups，说明旧版把命令当普通 prompt 消费了。
			if (extractGroupsArray(parsed)) {
				return false;
			}
			if (
				parsed.type === "assistant" ||
				parsed.type === "model_response" ||
				(typeof parsed.response === "string" &&
					parsed.command == null &&
					parsed.groups == null &&
					parsed.data == null)
			) {
				return true;
			}
		} catch {
			// ignore non-JSON log lines
		}
	}
	return false;
}

export function parseAntigravityUsageJson(input: {
	payload: unknown;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	const groups = extractGroupsArray(input.payload);
	if (!groups) {
		return null;
	}
	const pools: SubscriptionQuotaRawPoolObservation[] = [];

	for (const rawGroup of groups) {
		const groupRecord = asRecord(rawGroup);
		const groupName = readString(groupRecord?.name);
		const rawBuckets = Array.isArray(groupRecord?.buckets) ? groupRecord.buckets : [];
		if (!groupName || rawBuckets.length === 0) {
			continue;
		}
		let topWindow: SubscriptionQuotaWindowSnapshot | null = null;
		let secondaryWindow: SubscriptionQuotaWindowSnapshot | null = null;
		const intermediateWindows: SubscriptionQuotaWindowSnapshot[] = [];

		for (const rawBucketEntry of rawBuckets) {
			const bucket = asRecord(rawBucketEntry);
			if (!bucket) {
				continue;
			}
			// 关键避坑（orca #22511）：跳过 disabled === true 的桶，绝不当成 0% 已用！
			if (bucket.disabled === true) {
				continue;
			}
			const remainingFraction = bucket.remaining_fraction ?? bucket.remainingFraction;
			if (typeof remainingFraction !== "number" || !Number.isFinite(remainingFraction)) {
				continue;
			}
			const clampedRemaining = Math.min(100, Math.max(0, remainingFraction * 100));
			const usedPercent = Math.min(100, Math.max(0, 100 - clampedRemaining));
			const windowTag = readString(bucket.window)?.toLowerCase() ?? "";
			const bucketId = readString(bucket.id) ?? `${slugifyPoolId(groupName)}-${windowTag || "bucket"}`;
			const bucketLabel = readString(bucket.name) ?? groupName;
			const resetsAtEpochMs = parseIsoEpochMs(bucket.reset_time ?? bucket.resetTime);

			if (windowTag === "weekly") {
				topWindow = {
					windowId: bucketId,
					label: `${groupName} · ${bucketLabel}`,
					kind: "weekly",
					usedPercent,
					remainingPercent: clampedRemaining,
					windowMinutes: WEEKLY_WINDOW_MINUTES,
					resetsAtEpochMs,
					resetDescription: resetsAtEpochMs !== null ? new Date(resetsAtEpochMs).toISOString() : null,
				};
			} else if (windowTag === "5h") {
				secondaryWindow = {
					windowId: bucketId,
					label: `${groupName} · ${bucketLabel}`,
					kind: "session_5h",
					usedPercent,
					remainingPercent: clampedRemaining,
					windowMinutes: SESSION_WINDOW_MINUTES,
					resetsAtEpochMs,
					resetDescription: resetsAtEpochMs !== null ? new Date(resetsAtEpochMs).toISOString() : null,
				};
			} else {
				intermediateWindows.push({
					windowId: bucketId,
					label: `${groupName} · ${bucketLabel}`,
					kind: "custom",
					usedPercent,
					remainingPercent: clampedRemaining,
					windowMinutes: 0,
					resetsAtEpochMs,
					resetDescription: resetsAtEpochMs !== null ? new Date(resetsAtEpochMs).toISOString() : null,
				});
			}
		}

		if (topWindow || secondaryWindow || intermediateWindows.length > 0) {
			pools.push({
				poolId: slugifyPoolId(groupName),
				poolLabel: groupName,
				topWindow,
				secondaryWindow,
				intermediateWindows,
				resetCredits: [],
				overflowBalance: null,
				status: "ok",
				error: null,
				failureKind: null,
				retryAtEpochMs: null,
			});
		}
	}

	if (pools.length === 0) {
		return null;
	}

	return {
		providerId: "antigravity",
		accountFingerprint: input.accountFingerprint,
		planTierLabel: null,
		sampledAtEpochMs: input.sampledAtEpochMs,
		sourceKind: "active_cli",
		samplingInstanceId: input.samplingInstanceId,
		pools,
	};
}

export function parseAntigravityUsageStdout(input: {
	stdout: string;
	sampledAtEpochMs: number;
	samplingInstanceId: string;
	accountFingerprint: string;
}): SubscriptionQuotaRawAccountObservation | null {
	// 优先尝试整体 JSON 解析，其次逐行提取（stdout 可能夹杂前置日志）。
	try {
		const whole = JSON.parse(input.stdout.trim()) as unknown;
		const parsed = parseAntigravityUsageJson({ ...input, payload: whole });
		if (parsed) {
			return parsed;
		}
	} catch {
		// fall through to line-by-line scan
	}
	for (const line of input.stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) {
			continue;
		}
		try {
			const parsed = parseAntigravityUsageJson({ ...input, payload: JSON.parse(trimmed) as unknown });
			if (parsed) {
				return parsed;
			}
		} catch {
			// continue scanning
		}
	}
	return null;
}

export interface ProbeAntigravityQuotaOptions {
	agyBinary?: string;
	samplingInstanceId: string;
	runCommand?: (
		binary: string,
		args: readonly string[],
		timeoutMs: number,
		signal?: AbortSignal,
	) => Promise<{ stdout: string; stderr: string }>;
	now?: () => number;
	signal?: AbortSignal;
}

export async function probeAntigravityQuotaReadOnly(
	options: ProbeAntigravityQuotaOptions,
): Promise<SubscriptionQuotaRawAccountObservation> {
	const now = options.now ?? Date.now;
	const nowEpochMs = now();
	const accountFingerprint = computeAntigravityAccountFingerprint();

	if (antigravityUsageUnsupportedLatched) {
		return {
			providerId: "antigravity",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_cli",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Antigravity Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: "unavailable",
					error: "当前 agy 版本不支持无副作用 usage 查询，已熔断停止探测以防消耗配额。",
					failureKind: "usage_unavailable",
					retryAtEpochMs: null,
				},
			],
		};
	}

	const binary = options.agyBinary ?? "agy";
	const runner = options.runCommand ?? runAgySubprocessWithAbortCleanup;

	try {
		const { stdout } = await runner(binary, ["usage", "--json"], AGY_USAGE_TIMEOUT_MS, options.signal);
		if (doesAntigravityStdoutIndicateBillableModelTurn(stdout)) {
			antigravityUsageUnsupportedLatched = true;
			return {
				providerId: "antigravity",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_cli",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Antigravity Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "unavailable",
						error: "检测到 agy usage 输出疑似触发了模型回合，已立即熔断以防扣费。",
						failureKind: "usage_unavailable",
						retryAtEpochMs: null,
					},
				],
			};
		}
		const parsed = parseAntigravityUsageStdout({
			stdout,
			sampledAtEpochMs: nowEpochMs,
			samplingInstanceId: options.samplingInstanceId,
			accountFingerprint,
		});
		if (!parsed) {
			return {
				providerId: "antigravity",
				accountFingerprint,
				planTierLabel: null,
				sampledAtEpochMs: nowEpochMs,
				sourceKind: "active_cli",
				samplingInstanceId: options.samplingInstanceId,
				pools: [
					{
						poolId: "default",
						poolLabel: "Antigravity Subscription",
						topWindow: null,
						secondaryWindow: null,
						intermediateWindows: [],
						resetCredits: [],
						overflowBalance: null,
						status: "error",
						error: "无法解析 agy usage --json 输出。",
						failureKind: "parse",
						retryAtEpochMs: null,
					},
				],
			};
		}
		return parsed;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const isMissing = /ENOENT|not found/i.test(message);
		const isRateLimited = /429|rate.?limit/i.test(message);
		return {
			providerId: "antigravity",
			accountFingerprint,
			planTierLabel: null,
			sampledAtEpochMs: nowEpochMs,
			sourceKind: "active_cli",
			samplingInstanceId: options.samplingInstanceId,
			pools: [
				{
					poolId: "default",
					poolLabel: "Antigravity Subscription",
					topWindow: null,
					secondaryWindow: null,
					intermediateWindows: [],
					resetCredits: [],
					overflowBalance: null,
					status: isMissing ? "unavailable" : "error",
					error: message,
					failureKind: isMissing ? "cli_unavailable" : isRateLimited ? "rate_limited" : "usage_unavailable",
					retryAtEpochMs: null,
				},
			],
		};
	}
}
