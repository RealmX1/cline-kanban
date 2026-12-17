import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import type { Terminal as XtermHeadlessTerminal } from "@xterm/headless";
import * as headlessTerminalNamespace from "@xterm/headless";
import * as pty from "node-pty";
import treeKill from "tree-kill";
import type { ClaudeAccountUsageReading } from "../core/claude-account-usage-monitor-contract";
import { isQuotaControlPlaneSensitiveEnvKey } from "../core/quota-blind-environment-scrubbing";
import { isBinaryAvailableOnPath } from "../terminal/command-discovery";
import { type ClaudeConfigUsageCacheReadResult, readClaudeConfigUsageCache } from "./claude-config-usage-cache-reader";
import { analyzeClaudeUsagePtyScreen, isClaudeUsageLoading } from "./claude-usage-pty-screen-parser";

interface HeadlessTerminalConstructor {
	new (options?: {
		cols?: number;
		rows?: number;
		scrollback?: number;
		allowProposedApi?: boolean;
	}): XtermHeadlessTerminal;
}

const HeadlessTerminalCtor: HeadlessTerminalConstructor =
	(headlessTerminalNamespace as unknown as { default?: { Terminal?: HeadlessTerminalConstructor } }).default
		?.Terminal ?? (headlessTerminalNamespace as unknown as { Terminal: HeadlessTerminalConstructor }).Terminal;

export type ClaudeAccountUsageProbeErrorKind = "claude_unavailable" | "auth_required" | "rate_limited" | "probe_error";

export type ClaudeAccountUsageProbeRefreshResult =
	| {
			ok: true;
			reading: ClaudeAccountUsageReading;
			fromFreshCache: boolean;
	  }
	| {
			ok: false;
			errorKind: ClaudeAccountUsageProbeErrorKind;
			errorMessage: string;
			/** 已验证登录，但本次读取暂时失败。 */
			transientReadFailure?: boolean;
	  };

export interface ClaudeAccountUsageProbeRefreshOptions {
	minFreshFetchedAtEpochMs: number;
	bypassFreshCache: boolean;
	signal?: AbortSignal;
}

export interface ClaudeAccountUsageProbe {
	verifyAccount?: (uuid: string, signal: AbortSignal) => Promise<boolean>;
	refresh: (options: ClaudeAccountUsageProbeRefreshOptions) => Promise<ClaudeAccountUsageProbeRefreshResult>;
	getProbePid: () => number | null;
	dispose: () => Promise<void>;
}

export interface ClaudeUsageProbePtyHandle {
	pid: number;
	write: (data: string) => void;
	kill: () => void;
	onData: (listener: (data: string) => void) => void;
	onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => void;
}

export interface CreatePersistentPtyClaudeUsageProbeOptions {
	probeWorkingDirectoryPath: string;
	claudeBinary?: string;
	configJsonPath?: string;
	env?: NodeJS.ProcessEnv;
	isBinaryAvailable?: (binary: string) => boolean;
	checkLogin?: (signal?: AbortSignal) => Promise<boolean | null>;
	spawnPty?: (
		binary: string,
		args: string[],
		options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
	) => ClaudeUsageProbePtyHandle;
	readUsageCache?: () => Promise<ClaudeConfigUsageCacheReadResult>;
	killProcessTree?: (pid: number) => Promise<void>;
	startupTimeoutMs?: number;
	refreshTimeoutMs?: number;
	pollStepMs?: number;
	now?: () => number;
}

const DEFAULT_STARTUP_TIMEOUT_MS = 25_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 14_000;
const CLAUDE_INTERNAL_CACHE_FRESHNESS_TOLERANCE_MS = 90_000;
const DEFAULT_POLL_STEP_MS = 250;
const TAB_SWITCH_DELAY_MS = 320;
const KEY_SEQUENCE_DELAY_MS = 150;
const SCREEN_SETTLE_BEFORE_FALLBACK_POLLS = 4;

const ENV_KEYS_STRIPPED_FOR_PROBE = new Set([
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"TMUX",
	"TMUX_PANE",
	"KANBAN_TASK_ID",
	"KANBAN_WORKSPACE_ID",
	"KANBAN_RUNTIME_SESSION_INCARNATION_ID",
	"KANBAN_CONVERSATION_SESSION_ID",
]);

function buildProbeEnvironment(baseEnv: NodeJS.ProcessEnv): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined || ENV_KEYS_STRIPPED_FOR_PROBE.has(key) || isQuotaControlPlaneSensitiveEnvKey(key)) {
			continue;
		}
		result[key] = value;
	}
	result.TERM = "xterm-256color";
	result.COLORTERM = "truecolor";
	result.KANBAN_CLAUDE_USAGE_MONITOR_PROBE = "1";
	return result;
}

// 非登录时 Claude 也可能以退出码 1 返回有效 JSON。只取布尔值，不留存或记录账号信息。
export function parseClaudeLoginStatus(stdout: string): boolean | null {
	try {
		const data: unknown = JSON.parse(stdout);
		return data && typeof data === "object" && "loggedIn" in data && typeof data.loggedIn === "boolean"
			? data.loggedIn
			: null;
	} catch {
		return null;
	}
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0 || signal?.aborted) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function defaultKillProcessTree(pid: number): Promise<void> {
	await new Promise<void>((resolve) => {
		treeKill(pid, "SIGTERM", () => {
			resolve();
		});
	});
	const termDeadline = Date.now() + 1_500;
	while (isProcessAlive(pid) && Date.now() < termDeadline) {
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	if (!isProcessAlive(pid)) {
		return;
	}
	await new Promise<void>((resolve) => {
		treeKill(pid, "SIGKILL", () => {
			resolve();
		});
	});
	const killDeadline = Date.now() + 500;
	while (isProcessAlive(pid) && Date.now() < killDeadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

function readHeadlessTerminalLines(terminal: XtermHeadlessTerminal): string[] {
	const buffer = terminal.buffer.active;
	const startLine = Math.max(0, buffer.baseY);
	const endLine = Math.min(buffer.length, startLine + terminal.rows);
	const lines: string[] = [];
	for (let index = startLine; index < endLine; index += 1) {
		const line = buffer.getLine(index);
		lines.push(line ? line.translateToString(true) : "");
	}
	return lines;
}

function readingFallbackFingerprint(reading: ClaudeAccountUsageReading): string {
	return JSON.stringify({
		fiveHour: reading.fiveHour?.utilizationPercent ?? null,
		sevenDay: reading.sevenDay?.utilizationPercent ?? null,
		scoped: reading.scopedWeeklyLimits.map((item) => [item.scopeKey, item.utilizationPercent]),
		spend: reading.extraUsageSpend?.usedAmountMinor ?? null,
	});
}

export function createPersistentPtyClaudeUsageProbe(
	options: CreatePersistentPtyClaudeUsageProbeOptions,
): ClaudeAccountUsageProbe {
	const claudeBinary = options.claudeBinary ?? "claude";
	const isBinaryAvailable =
		options.isBinaryAvailable ??
		((binary: string) => isBinaryAvailableOnPath(binary, options.env ? (options.env.PATH ?? "") : process.env.PATH));
	const checkLogin =
		options.checkLogin ??
		((signal?: AbortSignal) =>
			new Promise<boolean | null>((resolve) => {
				mkdirSync(options.probeWorkingDirectoryPath, { recursive: true, mode: 0o700 });
				execFile(
					claudeBinary,
					["auth", "status", "--json"],
					{
						encoding: "utf8",
						cwd: options.probeWorkingDirectoryPath,
						env: buildProbeEnvironment(options.env ?? process.env),
						timeout: 8_000,
						maxBuffer: 64 * 1024,
						signal,
					},
					(error, stdout) => {
						const login = parseClaudeLoginStatus(stdout);
						resolve(!error || (error.code === 1 && login === false) ? login : null);
					},
				);
			}));
	const spawnPty =
		options.spawnPty ??
		((binary, args, spawnOptions) => pty.spawn(binary, args, spawnOptions) as ClaudeUsageProbePtyHandle);
	const readUsageCache =
		options.readUsageCache ??
		(() =>
			readClaudeConfigUsageCache({
				configJsonPath: options.configJsonPath,
				env: options.env,
			}));
	const killProcessTree = options.killProcessTree ?? defaultKillProcessTree;
	const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
	const refreshTimeoutMs = options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS;
	const pollStepMs = options.pollStepMs ?? DEFAULT_POLL_STEP_MS;
	const now = options.now ?? (() => Date.now());

	let ptyProcess: ClaudeUsageProbePtyHandle | null = null;
	let headlessTerminal: XtermHeadlessTerminal | null = null;
	let probePid: number | null = null;
	let probeAccount: string | null = null;
	let loadingRevision = 0;
	let lifecycleGeneration = 0;

	const disposePty = async (): Promise<void> => {
		const currentProcess = ptyProcess;
		const currentPid = probePid;
		const currentTerminal = headlessTerminal;
		ptyProcess = null;
		probeAccount = null;
		probePid = null;
		headlessTerminal = null;

		try {
			currentTerminal?.dispose();
		} catch {
			// Ignore headless terminal dispose errors.
		}
		// 先沿进程树回收（避免根进程先死导致子进程过继到 PID 1 后无法定位），再兜底 pty.kill()。
		if (currentPid !== null && currentPid > 0) {
			await killProcessTree(currentPid);
		}
		if (currentProcess) {
			try {
				currentProcess.kill();
			} catch {
				// Ignore already-exited process errors.
			}
		}
	};

	const readCurrentScreenAnalysis = (accountInfo: ClaudeConfigUsageCacheReadResult["accountInfo"]) => {
		if (!headlessTerminal) {
			return analyzeClaudeUsagePtyScreen([], { nowEpochMs: now(), accountInfo });
		}
		const lines = readHeadlessTerminalLines(headlessTerminal);
		return analyzeClaudeUsagePtyScreen(lines, { nowEpochMs: now(), accountInfo });
	};

	const sendOpenUsageCommand = async (signal?: AbortSignal): Promise<void> => {
		if (!ptyProcess) {
			return;
		}
		ptyProcess.write("/usage");
		await sleepWithAbort(KEY_SEQUENCE_DELAY_MS, signal);
		ptyProcess?.write("\r");
	};

	const sendTabSwitchRefresh = async (signal?: AbortSignal): Promise<void> => {
		if (!ptyProcess) {
			return;
		}
		// Left arrow (Status/Config tab) -> short pause -> Right arrow (Usage tab) triggers native /usage refetch.
		ptyProcess.write("\x1b[D");
		await sleepWithAbort(TAB_SWITCH_DELAY_MS, signal);
		ptyProcess?.write("\x1b[C");
	};

	const ensureProbeRunning = async (
		generation: number,
		signal?: AbortSignal,
	): Promise<
		| { ok: true; coldStarted: boolean }
		| { ok: false; errorKind: ClaudeAccountUsageProbeErrorKind; errorMessage: string }
	> => {
		if (generation !== lifecycleGeneration) {
			return { ok: false, errorKind: "probe_error", errorMessage: "Usage monitor probe has been stopped." };
		}
		if (ptyProcess && probePid !== null) {
			return { ok: true, coldStarted: false };
		}
		try {
			mkdirSync(options.probeWorkingDirectoryPath, { recursive: true });
		} catch (error) {
			return {
				ok: false,
				errorKind: "probe_error",
				errorMessage: `无法创建探针工作目录：${error instanceof Error ? error.message : String(error)}`,
			};
		}

		const terminal = new HeadlessTerminalCtor({
			cols: 120,
			rows: 40,
			scrollback: 200,
			allowProposedApi: true,
		});
		const spawnEnv = buildProbeEnvironment(options.env ?? process.env);

		let spawned: ClaudeUsageProbePtyHandle;
		try {
			spawned = spawnPty(claudeBinary, ["--safe-mode", "--no-chrome"], {
				name: "xterm-256color",
				cols: 120,
				rows: 40,
				cwd: options.probeWorkingDirectoryPath,
				env: spawnEnv,
			});
		} catch (error) {
			terminal.dispose();
			return {
				ok: false,
				errorKind: "probe_error",
				errorMessage: `启动 Claude 探针进程失败：${error instanceof Error ? error.message : String(error)}`,
			};
		}

		ptyProcess = spawned;
		headlessTerminal = terminal;
		probePid = spawned.pid;

		spawned.onData((chunk) => {
			if (headlessTerminal === terminal) {
				// 快速的 Loading → 完成可能发生在两次屏幕采样之间。
				if (isClaudeUsageLoading(stripVTControlCharacters(chunk))) {
					terminal.write(chunk, () => {
						if (headlessTerminal === terminal) loadingRevision++;
					});
				} else {
					terminal.write(chunk);
				}
			}
		});
		spawned.onExit(() => {
			if (ptyProcess === spawned) {
				ptyProcess = null;
				probePid = null;
			}
			if (headlessTerminal === terminal) {
				headlessTerminal = null;
				try {
					terminal.dispose();
				} catch {
					// Ignore terminal dispose error on exit.
				}
			}
		});

		const deadline = now() + startupTimeoutMs;
		let trustPromptConfirmed = false;
		let sentUsageCommand = false;

		while (now() < deadline) {
			if (signal?.aborted || generation !== lifecycleGeneration) {
				return { ok: false, errorKind: "probe_error", errorMessage: "探针启动被取消。" };
			}
			if (ptyProcess !== spawned) {
				return { ok: false, errorKind: "probe_error", errorMessage: "Claude 探针进程在启动完成前意外退出。" };
			}

			const analysis = readCurrentScreenAnalysis({
				accountUuid: null,
				emailAddress: null,
				organizationName: null,
				planTier: null,
			});

			if (analysis.hasAuthRequiredPrompt) {
				await disposePty();
				return {
					ok: false,
					errorKind: "auth_required",
					errorMessage: analysis.errorSnippet ?? "本机 Claude Code 尚未登录或登录态已失效，请运行 claude /login。",
				};
			}

			if (analysis.hasWorkspaceTrustPrompt && !trustPromptConfirmed) {
				trustPromptConfirmed = true;
				if (analysis.workspaceTrustNeedsDownArrow) {
					spawned.write("\x1b[B");
					await sleepWithAbort(KEY_SEQUENCE_DELAY_MS, signal);
				}
				spawned.write("\r");
				await sleepWithAbort(300, signal);
				continue;
			}

			if (analysis.hasUsageDialogVisible) {
				return { ok: true, coldStarted: true };
			}

			if (analysis.isMainPromptReady && !sentUsageCommand) {
				sentUsageCommand = true;
				await sendOpenUsageCommand(signal);
				await sleepWithAbort(400, signal);
				continue;
			}

			await sleepWithAbort(pollStepMs, signal);
		}

		// Startup timed out: try sending /usage once more if process is still alive, otherwise recycle.
		if (ptyProcess === spawned && !sentUsageCommand) {
			await sendOpenUsageCommand(signal);
			await sleepWithAbort(500, signal);
			return { ok: true, coldStarted: true };
		}

		await disposePty();
		return {
			ok: false,
			errorKind: "probe_error",
			errorMessage: "等待 Claude 探针进入 /usage 视图超时，将在下次轮询重试。",
		};
	};

	const waitForUsageUpdate = async (input: {
		generation: number;
		baselineFetchedAtMs: number;
		hasExistingCacheFileReading: boolean;
		coldStarted: boolean;
		preRefreshScreenFingerprint: string | null;
		loadingRevisionBeforeRefresh: number;
		timeoutMs: number;
		signal?: AbortSignal;
	}): Promise<
		| { kind: "cache_updated"; reading: ClaudeAccountUsageReading }
		| { kind: "screen_fallback_ready"; reading: ClaudeAccountUsageReading }
		| { kind: "auth_required"; message: string }
		| { kind: "rate_limited"; message: string }
		| { kind: "load_error"; message: string }
		| { kind: "process_exited" }
		| {
				kind: "timeout";
				fallbackReading: ClaudeAccountUsageReading | null;
				latestCacheReading: ClaudeAccountUsageReading | null;
		  }
	> => {
		const deadline = now() + input.timeoutMs;
		let latestFallbackReading: ClaudeAccountUsageReading | null = null;
		let latestFallbackFingerprint: string | null = null;
		let stableFallbackConsecutivePolls = 0;
		let observedLoadingTransition = false;
		let latestCacheReading: ClaudeAccountUsageReading | null = null;

		while (now() < deadline) {
			if (input.signal?.aborted || input.generation !== lifecycleGeneration) {
				return { kind: "timeout", fallbackReading: latestFallbackReading, latestCacheReading };
			}
			if (!ptyProcess) {
				return { kind: "process_exited" };
			}

			const cache = await readUsageCache();
			const observedAccount = cache.accountInfo.accountUuid ?? cache.accountInfo.emailAddress;
			if (probeAccount && observedAccount && observedAccount !== probeAccount) {
				return { kind: "load_error", message: "Claude 账号已变化，等待重新采集。" };
			}
			probeAccount ??= observedAccount;
			latestCacheReading = cache.reading;
			if (cache.reading && cache.reading.fetchedAtEpochMs > input.baselineFetchedAtMs) {
				return { kind: "cache_updated", reading: cache.reading };
			}

			const analysis = readCurrentScreenAnalysis(cache.accountInfo);
			if (analysis.hasAuthRequiredPrompt) {
				return {
					kind: "auth_required",
					message: analysis.errorSnippet ?? "本机 Claude Code 尚未登录或登录态已失效，请运行 claude /login。",
				};
			}
			if (analysis.hasRateLimitError) {
				return {
					kind: "rate_limited",
					message: analysis.errorSnippet ?? "Claude Usage 接口触发 429 限流，已进入指数退避。",
				};
			}
			if (analysis.hasGenericLoadError) {
				return {
					kind: "load_error",
					message: analysis.errorSnippet ?? "Claude /usage 加载失败，将在下次轮询重试。",
				};
			}
			if (analysis.isLoadingUsage) {
				observedLoadingTransition = true;
				stableFallbackConsecutivePolls = 0;
			} else if (analysis.fallbackReading) {
				const fingerprint = readingFallbackFingerprint(analysis.fallbackReading);
				if (fingerprint === latestFallbackFingerprint) {
					stableFallbackConsecutivePolls += 1;
				} else {
					latestFallbackFingerprint = fingerprint;
					stableFallbackConsecutivePolls = 1;
				}
				// 包括超时兜底在内，都只允许使用本轮确认刷新过的稳定画面。
				const screenConfirmedFresh =
					input.coldStarted ||
					observedLoadingTransition ||
					loadingRevision !== input.loadingRevisionBeforeRefresh ||
					input.preRefreshScreenFingerprint === null ||
					fingerprint !== input.preRefreshScreenFingerprint;
				if (screenConfirmedFresh && stableFallbackConsecutivePolls >= SCREEN_SETTLE_BEFORE_FALLBACK_POLLS) {
					latestFallbackReading = analysis.fallbackReading;
					if (!input.hasExistingCacheFileReading) {
						return { kind: "screen_fallback_ready", reading: analysis.fallbackReading };
					}
				}
			}

			await sleepWithAbort(pollStepMs, input.signal);
		}

		return { kind: "timeout", fallbackReading: latestFallbackReading, latestCacheReading };
	};

	const refresh = async (
		refreshOptions: ClaudeAccountUsageProbeRefreshOptions,
	): Promise<ClaudeAccountUsageProbeRefreshResult> => {
		const generation = lifecycleGeneration;
		// ~/.claude.json 在用户退出后仍可能有新鲜缓存，不能用缓存或存活的 PTY 推断登录。
		if (!isBinaryAvailable(claudeBinary)) {
			await disposePty();
			return { ok: false, errorKind: "claude_unavailable", errorMessage: "未检测到 Claude CLI。" };
		}
		const loggedIn = await checkLogin(refreshOptions.signal).catch(() => null);
		if (refreshOptions.signal?.aborted || generation !== lifecycleGeneration) {
			return { ok: false, errorKind: "probe_error", errorMessage: "探针刷新已取消。" };
		}
		if (loggedIn !== true) {
			await disposePty();
			return loggedIn === false
				? { ok: false, errorKind: "auth_required", errorMessage: "Claude 未登录，已暂停用量监测。" }
				: { ok: false, errorKind: "probe_error", errorMessage: "暂时无法确认 Claude 登录状态。" };
		}
		const cacheBefore = await readUsageCache();
		const account = cacheBefore.accountInfo.accountUuid ?? cacheBefore.accountInfo.emailAddress;
		if (ptyProcess && probeAccount && account && probeAccount !== account) {
			await disposePty();
		}

		if (refreshOptions.signal?.aborted || generation !== lifecycleGeneration) {
			return { ok: false, errorKind: "probe_error", errorMessage: "探针刷新已取消。" };
		}

		if (
			!refreshOptions.bypassFreshCache &&
			cacheBefore.reading &&
			cacheBefore.reading.fetchedAtEpochMs >= refreshOptions.minFreshFetchedAtEpochMs
		) {
			return {
				ok: true,
				reading: cacheBefore.reading,
				fromFreshCache: true,
			};
		}

		const baselineFetchedAtMs = cacheBefore.reading?.fetchedAtEpochMs ?? 0;
		const hasExistingCacheFileReading = cacheBefore.reading !== null;
		const startResult = await ensureProbeRunning(generation, refreshOptions.signal);
		if (!startResult.ok) {
			return startResult;
		}
		if (startResult.coldStarted || account) probeAccount = account;

		let preRefreshScreenFingerprint: string | null = null;
		const loadingRevisionBeforeRefresh = loadingRevision;
		if (!startResult.coldStarted) {
			const screenBefore = readCurrentScreenAnalysis(cacheBefore.accountInfo);
			preRefreshScreenFingerprint = screenBefore.fallbackReading
				? readingFallbackFingerprint(screenBefore.fallbackReading)
				: null;
			if (screenBefore.hasUsageDialogVisible) {
				await sendTabSwitchRefresh(refreshOptions.signal);
			} else if (screenBefore.isMainPromptReady) {
				await sendOpenUsageCommand(refreshOptions.signal);
			} else {
				ptyProcess?.write("\x1b");
				await sleepWithAbort(250, refreshOptions.signal);
				await sendOpenUsageCommand(refreshOptions.signal);
			}
		}

		const firstWait = await waitForUsageUpdate({
			generation,
			baselineFetchedAtMs,
			hasExistingCacheFileReading,
			coldStarted: startResult.coldStarted,
			loadingRevisionBeforeRefresh,
			preRefreshScreenFingerprint,
			timeoutMs: refreshTimeoutMs,
			signal: refreshOptions.signal,
		});

		if (firstWait.kind === "cache_updated" || firstWait.kind === "screen_fallback_ready") {
			return { ok: true, reading: firstWait.reading, fromFreshCache: false };
		}
		if (firstWait.kind === "auth_required") {
			await disposePty();
			return { ok: false, errorKind: "auth_required", errorMessage: firstWait.message };
		}
		if (firstWait.kind === "rate_limited") {
			// 限流时回收探针：一方面在 15–60 分钟退避期释放内存，另一方面杜绝旧 429 屏幕文案导致下次误判死循环。
			await disposePty();
			return { ok: false, errorKind: "rate_limited", errorMessage: firstWait.message };
		}
		if (firstWait.kind === "load_error") {
			await disposePty();
			return { ok: false, errorKind: "probe_error", errorMessage: firstWait.message };
		}

		// If Claude Code kept its own very recent cache (< 90s), accept it without treating as an error.
		if (
			firstWait.kind === "timeout" &&
			!refreshOptions.bypassFreshCache &&
			firstWait.latestCacheReading &&
			now() - firstWait.latestCacheReading.fetchedAtEpochMs <= CLAUDE_INTERNAL_CACHE_FRESHNESS_TOLERANCE_MS
		) {
			return { ok: true, reading: firstWait.latestCacheReading, fromFreshCache: true };
		}

		// Attempt one soft TUI recovery (Escape -> /usage) before recycling the probe.
		if (firstWait.kind === "timeout" && ptyProcess) {
			ptyProcess.write("\x1b");
			await sleepWithAbort(300, refreshOptions.signal);
			await sendOpenUsageCommand(refreshOptions.signal);
			const recoveryWait = await waitForUsageUpdate({
				generation,
				baselineFetchedAtMs,
				hasExistingCacheFileReading,
				coldStarted: false,
				loadingRevisionBeforeRefresh,
				preRefreshScreenFingerprint,
				timeoutMs: Math.min(8_000, refreshTimeoutMs),
				signal: refreshOptions.signal,
			});
			if (recoveryWait.kind === "cache_updated" || recoveryWait.kind === "screen_fallback_ready") {
				return { ok: true, reading: recoveryWait.reading, fromFreshCache: false };
			}
			if (recoveryWait.kind === "auth_required") {
				await disposePty();
				return { ok: false, errorKind: "auth_required", errorMessage: recoveryWait.message };
			}
			if (recoveryWait.kind === "rate_limited") {
				await disposePty();
				return { ok: false, errorKind: "rate_limited", errorMessage: recoveryWait.message };
			}
			if (recoveryWait.kind === "load_error") {
				await disposePty();
				return { ok: false, errorKind: "probe_error", errorMessage: recoveryWait.message };
			}
			if (
				recoveryWait.kind === "timeout" &&
				!refreshOptions.bypassFreshCache &&
				recoveryWait.latestCacheReading &&
				now() - recoveryWait.latestCacheReading.fetchedAtEpochMs <= CLAUDE_INTERNAL_CACHE_FRESHNESS_TOLERANCE_MS
			) {
				return { ok: true, reading: recoveryWait.latestCacheReading, fromFreshCache: true };
			}
			// 若旧缓存长时间未再更新（例如上游版本改了缓存结构），但 TUI 屏幕已成功渲染出有效读数，则降级采用屏幕兜底读数。
			const fallback =
				(recoveryWait.kind === "timeout" ? recoveryWait.fallbackReading : null) ?? firstWait.fallbackReading;
			if (fallback) {
				return { ok: true, reading: fallback, fromFreshCache: false };
			}
		} else if (firstWait.kind === "timeout" && firstWait.fallbackReading) {
			return { ok: true, reading: firstWait.fallbackReading, fromFreshCache: false };
		}

		await disposePty();
		return {
			ok: false,
			errorKind: "probe_error",
			errorMessage: "Claude /usage 刷新超时或探针已退出，已回收探针并将在下次轮询重启。",
			transientReadFailure: true,
		};
	};

	return {
		refresh,
		verifyAccount: async (uuid, signal) => {
			if (
				signal.aborted ||
				!isBinaryAvailable(claudeBinary) ||
				(await checkLogin(signal)) !== true ||
				signal.aborted
			)
				return false;
			return (await readUsageCache()).accountInfo.accountUuid === uuid;
		},
		getProbePid: () => probePid,
		dispose: async () => {
			lifecycleGeneration += 1;
			await disposePty();
		},
	};
}
