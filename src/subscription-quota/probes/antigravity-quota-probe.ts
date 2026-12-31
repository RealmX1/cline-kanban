import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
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

// 只提取可公开的错误分类。JSON 错误和 stderr 可能含令牌、账号及完整命令。
function usageFailureKind(message: string) {
	if (/ENOENT|agy: (command )?not found|cli_unavailable/i.test(message)) return "cli_unavailable";
	if (
		/not (logged|signed) in|please (log|sign) in|run [`'"]?agy login|unauthenticated|login required|missing_credentials/i.test(
			message,
		)
	)
		return "missing_credentials";
	if (/(?:^\s*|(?:http|code|status|error)["':=\s]+)429\b|rate[ _-]?limit|resource_exhausted/i.test(message))
		return "rate_limited";
	return null;
}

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
					if (child.exitCode === null && child.signalCode === null) {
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
				const kind =
					code === 127
						? "cli_unavailable"
						: (usageFailureKind(stderr) ?? usageFailureKind(stdout) ?? "usage_unavailable");
				finish({
					ok: false,
					error: new Error(`agy usage exited with code ${code ?? "null"}: ${kind}`),
				});
			}
		});
	});
}

let antigravityUsageUnsupportedLatched = false;

export function resetAntigravityUsageUnsupportedLatchForTests(): void {
	antigravityUsageUnsupportedLatched = false;
}

export function isAntigravityUsageUnsupportedLatched(): boolean {
	return antigravityUsageUnsupportedLatched;
}

/**
 * F12：统一计算本机 Antigravity 账号指纹（探针与多设备选主共用同一真源），
 * 优先使用 agy 自己的登录记录。没有可确认的身份时，主机兜底指纹只用于选主，不能标记共用。
 */
export function resolveAntigravityAccountIdentity(): {
	accountFingerprint: string;
	hasLocalAccountFile: boolean;
	canShareIdentity: boolean;
	maskedEmail: string | null;
	credentialRevision: string | null;
} {
	const nativeAccount = join(homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
	const legacyAccount = join(homedir(), ".gemini", "antigravity-cli", "auth.json");
	// 原生记录存在但无法识别时，不把其他 Gemini 客户端或旧配置的账号套给当前读数。
	const candidatePaths = existsSync(nativeAccount)
		? [nativeAccount]
		: [
				legacyAccount,
				join(homedir(), ".gemini", "antigravity-cli", "settings.json"),
				join(homedir(), ".gemini", "oauth_creds.json"),
			];
	let foundReadableCredentialFile = false;
	let fallbackCredentialRevision: string | null = null;
	for (const candidatePath of candidatePaths) {
		if (!existsSync(candidatePath)) {
			continue;
		}
		try {
			// 兼容预测服务原来的选主指纹，设备共享不得采用设置文件和其他 Gemini 客户端的身份。
			const canShareIdentity = candidatePath === nativeAccount || candidatePath === legacyAccount;
			const rawText = readFileSync(candidatePath, "utf8");
			const credentialRevision = createHash("sha256")
				.update(candidatePath)
				.update("\0")
				.update(rawText)
				.digest("hex");
			const raw = JSON.parse(rawText) as Record<string, unknown>;
			if (typeof raw === "object" && raw !== null && Object.keys(raw).length > 0) {
				foundReadableCredentialFile = true;
				fallbackCredentialRevision ??= credentialRevision;
			}
			// R14：统一归一化邮箱字段（email / accountEmail / account_email / userEmail）和账号 ID 字段，
			// 杜绝同一账号因字段名不同在跨设备间产生不同指纹。
			const account = asRecord(raw.account) ?? asRecord(raw.user);
			const email = [
				raw.id_token_email,
				raw.email,
				raw.accountEmail,
				raw.account_email,
				raw.userEmail,
				account?.email,
			]
				.map(readString)
				.find((value) => value && /^[^@\s]+@[\w.-]+$/u.test(value))
				?.toLowerCase();
			if (email) {
				return {
					accountFingerprint: computeSubscriptionAccountFingerprint("antigravity", `email:${email}`),
					hasLocalAccountFile: true,
					canShareIdentity,
					maskedEmail: canShareIdentity ? email.replace(/^(.).*@/u, "$1***@").slice(0, 254) : null,
					credentialRevision,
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
						canShareIdentity,
						maskedEmail: null,
						credentialRevision,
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
		canShareIdentity: false,
		maskedEmail: null,
		credentialRevision: fallbackCredentialRevision,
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
	if (!root || root.error || /^(error|failed|failure)$/i.test(readString(root.status) ?? "")) {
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
	forDeviceDisplay?: boolean;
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
		if (!groupName || (!input.forDeviceDisplay && rawBuckets.length === 0)) {
			continue;
		}
		let topWindow: SubscriptionQuotaWindowSnapshot | null = null;
		let secondaryWindow: SubscriptionQuotaWindowSnapshot | null = null;
		const intermediateWindows: SubscriptionQuotaWindowSnapshot[] = [];
		let hasEnabledBucket = false;

		for (const rawBucketEntry of rawBuckets) {
			const bucket = asRecord(rawBucketEntry);
			if (!bucket) {
				continue;
			}
			// 关键避坑（orca #22511）：跳过 disabled === true 的桶，绝不当成 0% 已用！
			if (bucket.disabled === true) {
				continue;
			}
			hasEnabledBucket = true;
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
				if (input.forDeviceDisplay && topWindow && topWindow.usedPercent >= usedPercent) continue;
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
				if (input.forDeviceDisplay && secondaryWindow && secondaryWindow.usedPercent >= usedPercent) continue;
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

		if (
			topWindow ||
			secondaryWindow ||
			intermediateWindows.length > 0 ||
			(input.forDeviceDisplay && (hasEnabledBucket || rawBuckets.length === 0))
		) {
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

	if (pools.length === 0 && !input.forDeviceDisplay) {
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
	forDeviceDisplay?: boolean;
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
	let empty: SubscriptionQuotaRawAccountObservation | null = null;
	for (const line of input.stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) {
			continue;
		}
		try {
			const payload = JSON.parse(trimmed) as unknown;
			const parsed = parseAntigravityUsageJson({ ...input, payload });
			if (parsed?.pools.some((pool) => pool.topWindow !== null || pool.secondaryWindow !== null)) return parsed;
			if (parsed || asRecord(payload)?.error || asRecord(payload)?.status) empty = parsed;
		} catch {
			// continue scanning
		}
	}
	return empty;
}

export interface ProbeAntigravityQuotaOptions {
	agyBinary?: string;
	onDeviceObservation?: (observation: SubscriptionQuotaRawAccountObservation) => void;
	/** 设备展示保留用量缺失的模型组，预测服务仍只接收有读数的池。 */
	forDeviceDisplay?: boolean;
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
	const initialIdentity = resolveAntigravityAccountIdentity();
	const accountFingerprint = initialIdentity.accountFingerprint;
	const emitFailureObservation = (
		observation: SubscriptionQuotaRawAccountObservation,
	): SubscriptionQuotaRawAccountObservation => {
		if (options.onDeviceObservation && !options.signal?.aborted) {
			// 若探针执行期间本机凭据已重登或变更，不把旧凭据的失败观察绑定到新凭据上。
			const afterIdentity = resolveAntigravityAccountIdentity();
			if (
				afterIdentity.accountFingerprint === initialIdentity.accountFingerprint &&
				afterIdentity.credentialRevision === initialIdentity.credentialRevision
			) {
				options.onDeviceObservation(observation);
			}
		}
		return observation;
	};

	if (antigravityUsageUnsupportedLatched) {
		return emitFailureObservation({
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
		});
	}

	const binary = options.agyBinary ?? "agy";
	const runner = options.runCommand ?? runAgySubprocessWithAbortCleanup;

	try {
		const { stdout, stderr } = await runner(binary, ["usage", "--json"], AGY_USAGE_TIMEOUT_MS, options.signal);
		if (doesAntigravityStdoutIndicateBillableModelTurn(stdout)) {
			antigravityUsageUnsupportedLatched = true;
			return emitFailureObservation({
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
			});
		}
		const display =
			options.onDeviceObservation && !options.signal?.aborted
				? parseAntigravityUsageStdout({
						stdout,
						forDeviceDisplay: true,
						sampledAtEpochMs: nowEpochMs,
						samplingInstanceId: options.samplingInstanceId,
						accountFingerprint,
					})
				: null;
		const parsed = parseAntigravityUsageStdout({
			stdout,
			forDeviceDisplay: options.forDeviceDisplay,
			sampledAtEpochMs: nowEpochMs,
			samplingInstanceId: options.samplingInstanceId,
			accountFingerprint,
		});
		if (!parsed) {
			const failureObservation: SubscriptionQuotaRawAccountObservation = {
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
						failureKind: usageFailureKind(stdout) ?? usageFailureKind(stderr) ?? "parse",
						retryAtEpochMs: null,
					},
				],
			};
			// 合法空模型组、全禁用桶或无数值桶在预测视图返回 null，但在设备展示视图属于已登录，不能误发失败回调。
			if (display) {
				options.onDeviceObservation?.(display);
				return failureObservation;
			}
			return emitFailureObservation(failureObservation);
		}
		if (display) options.onDeviceObservation?.(display);
		return parsed;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const failureKind = usageFailureKind(message) ?? "usage_unavailable";
		return emitFailureObservation({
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
					status: failureKind === "cli_unavailable" ? "unavailable" : "error",
					error: message,
					failureKind,
					retryAtEpochMs: null,
				},
			],
		});
	}
}
