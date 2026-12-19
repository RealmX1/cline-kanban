import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
	buildSignedPackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceArtifactIdentity,
	type PackagedBrowserAcceptanceDiagnosticCode,
	type PackagedBrowserAcceptanceProducerKind,
	type PackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceSourceIdentity,
} from "../core/packaged-browser-acceptance-receipt-contract";
import {
	computePackagedBrowserSpecFingerprintSha256,
	discoverAndEvaluatePackagedBrowserAcceptanceReuse,
	fingerprintPackagedDistributionForBrowserAcceptance,
	readAppVersionFromRepoOrDistribution,
	resolveCleanGitSourceIdentity,
	writePackagedBrowserAcceptanceReceipt,
} from "../validation-cache/packaged-browser-acceptance-receipt-store";

export interface PackagedBrowserEnvironmentPreflightResult {
	ok: boolean;
	diagnosticCode: PackagedBrowserAcceptanceDiagnosticCode | null;
	message: string | null;
	playwrightVersion: string;
	browserVersion: string | null;
}

export interface RunPackagedBrowserAcceptanceOptions {
	distributionDirectoryPath: string;
	repoRootPath: string;
	nodeBinaryPath?: string;
	producerKind?: PackagedBrowserAcceptanceProducerKind;
	producerRunId?: string | null;
	machineId?: string | null;
	sourceIdentityOverride?: PackagedBrowserAcceptanceSourceIdentity | null;
	trustedReceiptFilePaths?: readonly string[];
	receiptStoreDirectory?: string;
	explicitReceiptOutputPath?: string | null;
	allowReuse?: boolean;
	allowHeadlessProtocolFallbackWhenLayerAReused?: boolean;
	diagnosticsRootDirectory?: string;
	/** 当 `repoRootPath` 为外部宿主测试套件仓库时，指定被测候选自身的依赖根（挂接其 `node_modules`/`package.json`），避免混用宿主依赖。 */
	candidateRuntimeRootPath?: string;
	/** 当外层调度器（如主线测试列车）已将本编排进程置于单一 `detached` 进程组中管理时设为 true，所有子进程共享该进程组以便统一回收。 */
	inheritProcessGroup?: boolean;
	env?: NodeJS.ProcessEnv;
	/** 仅供自动化单测注入隔离预检结果，生产路径留空。 */
	preflightOverride?: () => Promise<PackagedBrowserEnvironmentPreflightResult>;
	/** 仅供自动化单测注入模拟的 Playwright 执行结果，生产路径留空。 */
	layerExecutionOverride?: (layer: "mock" | "live", context: { baseUrl: string }) => Promise<PlaywrightRunSummary>;
}

export interface RunPackagedBrowserAcceptanceResult {
	receipt: PackagedBrowserAcceptanceReceipt;
	storeReceiptPath: string;
	explicitOutputPath: string | null;
	reusedLayerA: boolean;
	reusedLayerB: boolean;
}

export interface LiveSmokeAssertionsSnapshot {
	assetsHealthy: boolean;
	zeroErrorBoundary: boolean;
	zeroPageErrors: boolean;
	initialSnapshotLoaded: boolean;
	liveDeltaUpdated: boolean;
	postReloadLiveDeltaUpdated: boolean;
}

export interface PlaywrightRunSummary {
	passed: boolean;
	passedCount: number;
	failedCount: number;
	durationMs: number;
	diagnosticCode: PackagedBrowserAcceptanceDiagnosticCode | null;
	failureSummary: string | null;
	liveAssertions?: LiveSmokeAssertionsSnapshot;
}

const ENVIRONMENT_BLOCKED_DIAGNOSTIC_CODES = new Set<PackagedBrowserAcceptanceDiagnosticCode>([
	"sandbox_blocked",
	"playwright_package_missing",
	"browser_binary_missing",
	"browser_launch_unsupported",
]);

const DEFAULT_FALSE_LIVE_ASSERTIONS: LiveSmokeAssertionsSnapshot = {
	assetsHealthy: false,
	zeroErrorBoundary: false,
	zeroPageErrors: false,
	initialSnapshotLoaded: false,
	liveDeltaUpdated: false,
	postReloadLiveDeltaUpdated: false,
};

const isolatedRuntimeDiagnosticsSchema = z.object({
	result: z.object({
		data: z.object({
			runtimeProcessId: z.number(),
			runtimeLoadedEntrypointSha256: z.string(),
			runtimeIdentity: z.object({
				runtimeHomeDirectoryPath: z.string(),
				runtimePort: z.number(),
			}),
		}),
	}),
});

function isTruthyEnv(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

function isPathInsideDirectory(candidatePath: string, directoryPath: string): boolean {
	const rel = relative(directoryPath, candidatePath);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function evaluatePackagedBrowserSandboxGuard(env: NodeJS.ProcessEnv = process.env): {
	allowed: boolean;
	message: string | null;
} {
	if (isTruthyEnv(env.KANBAN_RVF_REVIEWER_SESSION)) {
		return {
			allowed: false,
			message:
				"当前处于简化 RVF 审核席会话（KANBAN_RVF_REVIEWER_SESSION=1），禁止拉起真实浏览器（sandbox_blocked）。",
		};
	}
	if (env.CODEX_SANDBOX?.trim().toLowerCase() === "seatbelt") {
		return {
			allowed: false,
			message:
				"当前处于 Codex macOS Seatbelt 沙箱（CODEX_SANDBOX=seatbelt），禁止拉起真实浏览器（sandbox_blocked）。",
		};
	}
	if (isTruthyEnv(env.CODEX_SANDBOX_NETWORK_DISABLED)) {
		return {
			allowed: false,
			message:
				"当前处于 Codex 断网沙箱（CODEX_SANDBOX_NETWORK_DISABLED=1），禁止拉起本地服务与浏览器（sandbox_blocked）。",
		};
	}
	return { allowed: true, message: null };
}

/**
 * 构造生产包隔离真实服务的全量白名单环境变量：
 * - 不继承任何 KANBAN_TASK_* / KANBAN_RUNTIME_* / TMUX / TMUX_PANE / KANBAN_PREVIOUS_RELEASE_WEB_ROOT；
 * - 显式隔离配额控制面、禁用后台轮询（防止空 HOME 下回退读取 macOS Keychain）、禁用 Claude 用量监控并隔离全部 Agent 凭据目录。
 */
export function buildIsolatedPackagedRuntimeEnvironment(input: {
	scratchRootDirectory: string;
	nodeBinaryPath: string;
}): NodeJS.ProcessEnv {
	const homeDirectory = join(input.scratchRootDirectory, "home");
	const temporaryDirectory = join(input.scratchRootDirectory, "tmp");
	return {
		PATH: `${dirname(input.nodeBinaryPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
		HOME: homeDirectory,
		USERPROFILE: homeDirectory,
		XDG_CONFIG_HOME: join(homeDirectory, ".config"),
		XDG_DATA_HOME: join(homeDirectory, ".local", "share"),
		TMPDIR: temporaryDirectory,
		CODEX_HOME: join(homeDirectory, ".codex"),
		CODEX_SQLITE_HOME: join(homeDirectory, ".codex"),
		CLAUDE_CONFIG_DIR: join(homeDirectory, ".claude"),
		KIMI_CODE_HOME: join(homeDirectory, ".kimi"),
		CURSOR_CONFIG_DIR: join(homeDirectory, ".cursor"),
		KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: join(homeDirectory, "relation-ledger"),
		KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS: join(homeDirectory, "quota-control-plane"),
		KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS: "1",
		KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED: "1",
		KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT: join(homeDirectory, "claude-account-usage"),
		KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT: join(homeDirectory, "task-incident-archive"),
		KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT: join(homeDirectory, "dispatched-work-monitoring"),
		KANBAN_DISPATCHED_WORK_MONITORING_DISABLED: "1",
		KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR: join(homeDirectory, "runtime-logs"),
		KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR: join(homeDirectory, "diagnostic-journals"),
		KANBAN_SHARED_VALIDATION_RECEIPTS: "off",
		KANBAN_NO_AUTO_UPDATE: "1",
		NO_COLOR: "1",
	};
}

function buildSanitizedPlaywrightEnv(
	sourceEnv: NodeJS.ProcessEnv,
	extraEnv: Record<string, string>,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (value === undefined) continue;
		if (
			key.startsWith("KANBAN_TASK_") ||
			key.startsWith("KANBAN_RUNTIME_") ||
			key === "TMUX" ||
			key === "TMUX_PANE" ||
			key === "KANBAN_PREVIOUS_RELEASE_WEB_ROOT"
		) {
			continue;
		}
		env[key] = value;
	}
	return { ...env, ...extraEnv };
}

function execFileWithTimeout(
	command: string,
	args: readonly string[],
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
	},
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
	return new Promise((resolvePromise) => {
		execFile(
			command,
			[...args],
			{
				cwd: options.cwd,
				env: options.env,
				timeout: options.timeoutMs,
				maxBuffer: 16 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (!error) {
					resolvePromise({ exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
					return;
				}
				const errObj = error as NodeJS.ErrnoException & { killed?: boolean; code?: number | string };
				const timedOut = Boolean(errObj.killed);
				const exitCode = typeof errObj.code === "number" ? errObj.code : 1;
				resolvePromise({
					exitCode,
					stdout: String(stdout),
					stderr: String(stderr || error.message),
					timedOut,
				});
			},
		);
	});
}

async function terminateChildProcessGracefully(
	child: ChildProcess,
	graceMs = 5_000,
	detachedGroup = process.platform !== "win32",
): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		child.stdout?.destroy();
		child.stderr?.destroy();
		return true;
	}
	const closed = new Promise<boolean>((resolvePromise) => {
		child.once("close", () => resolvePromise(true));
	});
	try {
		if (child.pid && detachedGroup) {
			process.kill(-child.pid, "SIGTERM");
		} else {
			child.kill("SIGTERM");
		}
	} catch {
		child.kill("SIGTERM");
	}
	const exitedGracefully = await Promise.race([closed, delay(graceMs, false, { ref: false })]);
	if (exitedGracefully) {
		child.stdout?.destroy();
		child.stderr?.destroy();
		return true;
	}
	try {
		if (child.pid && detachedGroup) {
			process.kill(-child.pid, "SIGKILL");
		} else {
			child.kill("SIGKILL");
		}
	} catch {
		child.kill("SIGKILL");
	}
	const killed = await Promise.race([closed, delay(3_000, false, { ref: false })]);
	child.stdout?.destroy();
	child.stderr?.destroy();
	return killed;
}

export async function preflightPackagedBrowserEnvironment(input: {
	repoRootPath: string;
	nodeBinaryPath: string;
	env?: NodeJS.ProcessEnv;
}): Promise<PackagedBrowserEnvironmentPreflightResult> {
	const env = input.env ?? process.env;
	const sandboxGuard = evaluatePackagedBrowserSandboxGuard(env);
	if (!sandboxGuard.allowed) {
		return {
			ok: false,
			diagnosticCode: "sandbox_blocked",
			message: sandboxGuard.message,
			playwrightVersion: "unknown",
			browserVersion: null,
		};
	}

	const webUiDir = join(input.repoRootPath, "web-ui");
	const pwPkgJsonPath = join(webUiDir, "node_modules", "@playwright", "test", "package.json");
	if (!existsSync(pwPkgJsonPath)) {
		return {
			ok: false,
			diagnosticCode: "playwright_package_missing",
			message: `未找到 web-ui/@playwright/test（${pwPkgJsonPath}），请先运行 npm ci --prefix web-ui`,
			playwrightVersion: "missing",
			browserVersion: null,
		};
	}

	let playwrightVersion = "unknown";
	try {
		const parsed = JSON.parse(await readFile(pwPkgJsonPath, "utf8")) as { version?: unknown };
		if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
			playwrightVersion = parsed.version.trim();
		}
	} catch {
		playwrightVersion = "unknown";
	}

	const probeScript = [
		'const pw = require("@playwright/test");',
		"(async () => {",
		"  const browser = await pw.chromium.launch({ headless: true, timeout: 10000 });",
		"  const version = browser.version();",
		"  await browser.close();",
		'  process.stdout.write(JSON.stringify({ ok: true, browserVersion: version }) + "\\n");',
		"})().catch((err) => {",
		'  process.stderr.write((err && err.message ? err.message : String(err)) + "\\n");',
		"  process.exit(1);",
		"});",
	].join("\n");

	const probeResult = await execFileWithTimeout(input.nodeBinaryPath, ["-e", probeScript], {
		cwd: webUiDir,
		env: buildSanitizedPlaywrightEnv(env, {}),
		timeoutMs: 15_000,
	});

	if (probeResult.exitCode === 0) {
		try {
			const parsed = JSON.parse(probeResult.stdout.trim().split(/\r?\n/u).pop() || "{}") as {
				browserVersion?: unknown;
			};
			return {
				ok: true,
				diagnosticCode: null,
				message: null,
				playwrightVersion,
				browserVersion: typeof parsed.browserVersion === "string" ? parsed.browserVersion : null,
			};
		} catch {
			return {
				ok: true,
				diagnosticCode: null,
				message: null,
				playwrightVersion,
				browserVersion: null,
			};
		}
	}

	const combined = `${probeResult.stderr}\n${probeResult.stdout}`.trim();
	if (
		/Executable doesn't exist|Please run the following command to download new browsers|playwright install/iu.test(
			combined,
		)
	) {
		return {
			ok: false,
			diagnosticCode: "browser_binary_missing",
			message: `缺少 Chromium 浏览器可执行文件，请运行 \`npx --prefix web-ui playwright install chromium\`。原始诊断：${combined.slice(0, 400)}`,
			playwrightVersion,
			browserVersion: null,
		};
	}

	return {
		ok: false,
		diagnosticCode: "browser_launch_unsupported",
		message: `Chromium 无头启动失败（可能缺少系统共享库或宿主环境不支持，Linux 可尝试 \`npx --prefix web-ui playwright install-deps chromium\`）。原始诊断：${combined.slice(0, 400)}`,
		playwrightVersion,
		browserVersion: null,
	};
}

function classifyPlaywrightFailure(
	layer: "mock" | "live",
	failureText: string,
	timedOut: boolean,
): PackagedBrowserAcceptanceDiagnosticCode {
	if (timedOut) return "timeout";
	if (/Minified React error|Maximum update depth exceeded|The above error occurred in/iu.test(failureText)) {
		return "react_runtime_error";
	}
	if (/AppErrorBoundary|Cline hit an unexpected UI error|app-error-boundary-fallback/iu.test(failureText)) {
		return "error_boundary_rendered";
	}
	if (/静态生产资产不得 4xx\/5xx|首页与生产静态资产必须全部 2xx\/304/iu.test(failureText)) {
		return "assets_load_failed";
	}
	if (layer === "live" && /post-reload live card/iu.test(failureText)) {
		return "post_reload_realtime_update_failed";
	}
	if (layer === "live" && /live delta card/iu.test(failureText)) {
		return "realtime_update_failed";
	}
	if (/Executable doesn't exist|playwright install/iu.test(failureText)) {
		return "browser_binary_missing";
	}
	if (/error while loading shared libraries|Failed to launch|SIGABRT|SIGTRAP/iu.test(failureText)) {
		return "browser_launch_unsupported";
	}
	return "unknown_failure";
}

export function parsePlaywrightJsonReportStrict(input: {
	rawReportText: string | null;
	stdout: string;
	stderr: string;
	exitCode: number;
	timedOut: boolean;
	durationMs: number;
	layer: "mock" | "live";
	minExpectedTests: number;
}): PlaywrightRunSummary {
	let passedCount = 0;
	let failedCount = 0;
	let skippedCount = 0;
	let flakyCount = 0;
	let parsedReportOk = false;
	const errorMessages: string[] = [];

	if (input.rawReportText) {
		try {
			const report = JSON.parse(input.rawReportText) as {
				stats?: { expected?: number; unexpected?: number; skipped?: number; flaky?: number };
				suites?: unknown[];
				errors?: Array<{ message?: string }>;
			};
			if (report.stats) {
				parsedReportOk = true;
				passedCount = Number(report.stats.expected ?? 0);
				failedCount = Number(report.stats.unexpected ?? 0);
				skippedCount = Number(report.stats.skipped ?? 0);
				flakyCount = Number(report.stats.flaky ?? 0);
			}
			for (const err of report.errors ?? []) {
				if (err.message) errorMessages.push(err.message);
			}
			const collectSuiteErrors = (suites: unknown[] | undefined) => {
				if (!Array.isArray(suites)) return;
				for (const suite of suites) {
					if (!suite || typeof suite !== "object") continue;
					const record = suite as { suites?: unknown[]; specs?: unknown[] };
					collectSuiteErrors(record.suites);
					if (!Array.isArray(record.specs)) continue;
					for (const spec of record.specs) {
						if (!spec || typeof spec !== "object") continue;
						const specRecord = spec as { title?: string; tests?: unknown[] };
						for (const testItem of specRecord.tests ?? []) {
							if (!testItem || typeof testItem !== "object") continue;
							const testRecord = testItem as {
								results?: Array<{ status?: string; errors?: Array<{ message?: string }> }>;
							};
							for (const res of testRecord.results ?? []) {
								if (res.status === "failed" || res.status === "timedOut") {
									const msg = (res.errors ?? [])
										.map((e) => e.message ?? "")
										.filter(Boolean)
										.join(" | ");
									errorMessages.push(`${specRecord.title ?? "spec"}: ${msg || res.status}`);
								}
							}
						}
					}
				}
			};
			collectSuiteErrors(report.suites);
		} catch {
			parsedReportOk = false;
		}
	}

	const passed =
		parsedReportOk &&
		input.exitCode === 0 &&
		!input.timedOut &&
		failedCount === 0 &&
		skippedCount === 0 &&
		flakyCount === 0 &&
		passedCount >= input.minExpectedTests;

	if (passed) {
		return {
			passed: true,
			passedCount,
			failedCount: 0,
			durationMs: input.durationMs,
			diagnosticCode: null,
			failureSummary: null,
		};
	}

	const coverageReasons: string[] = [];
	if (!parsedReportOk) {
		coverageReasons.push("无法读取或解析 Playwright JSON 报告文件（fail-closed 拒绝判绿）");
	} else {
		if (skippedCount > 0) coverageReasons.push(`检测到 ${skippedCount} 条跳过用例（禁止部分跳过判绿）`);
		if (flakyCount > 0) coverageReasons.push(`检测到 ${flakyCount} 条抖动用例`);
		if (passedCount < input.minExpectedTests && failedCount === 0) {
			coverageReasons.push(`实际通过用例数 ${passedCount} 低于要求下限 ${input.minExpectedTests}`);
		}
	}

	const combinedFailureText = [
		...coverageReasons,
		...errorMessages,
		input.stderr.trim(),
		errorMessages.length === 0 ? input.stdout.trim().slice(-1500) : "",
	]
		.filter(Boolean)
		.join("\n");

	return {
		passed: false,
		passedCount,
		failedCount: Math.max(failedCount, skippedCount > 0 || passedCount < input.minExpectedTests ? 1 : 1),
		durationMs: input.durationMs,
		diagnosticCode: classifyPlaywrightFailure(input.layer, combinedFailureText, input.timedOut),
		failureSummary: (combinedFailureText || `Playwright 失败 (exitCode=${input.exitCode})`).slice(0, 1200),
	};
}

async function readLiveAssertionsFile(filePath: string): Promise<LiveSmokeAssertionsSnapshot | undefined> {
	if (!existsSync(filePath)) return undefined;
	try {
		const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<LiveSmokeAssertionsSnapshot>;
		return {
			assetsHealthy: raw.assetsHealthy === true,
			zeroErrorBoundary: raw.zeroErrorBoundary === true,
			zeroPageErrors: raw.zeroPageErrors === true,
			initialSnapshotLoaded: raw.initialSnapshotLoaded === true,
			liveDeltaUpdated: raw.liveDeltaUpdated === true,
			postReloadLiveDeltaUpdated: raw.postReloadLiveDeltaUpdated === true,
		};
	} catch {
		return undefined;
	}
}

async function runPlaywrightPackagedLayer(input: {
	repoRootPath: string;
	nodeBinaryPath: string;
	layer: "mock" | "live";
	baseUrl: string;
	fixtureRepoPath?: string;
	expectedRuntimePid?: number;
	expectedRuntimeHome?: string;
	outputDir: string;
	reportFilePath: string;
	liveAssertionsFilePath?: string;
	timeoutMs: number;
	env: NodeJS.ProcessEnv;
}): Promise<PlaywrightRunSummary> {
	const webUiDir = join(input.repoRootPath, "web-ui");
	const playwrightCliPath = join(webUiDir, "node_modules", "@playwright", "test", "cli.js");
	const startedAt = Date.now();
	const result = await execFileWithTimeout(
		input.nodeBinaryPath,
		[playwrightCliPath, "test", "--config", "playwright.packaged.config.ts"],
		{
			cwd: webUiDir,
			env: buildSanitizedPlaywrightEnv(input.env, {
				KANBAN_PACKAGED_ACCEPTANCE_LAYER: input.layer,
				KANBAN_PACKAGED_ACCEPTANCE_BASE_URL: input.baseUrl,
				KANBAN_PACKAGED_ACCEPTANCE_OUTPUT_DIR: input.outputDir,
				KANBAN_PACKAGED_ACCEPTANCE_REPORT_FILE: input.reportFilePath,
				...(input.fixtureRepoPath
					? {
							KANBAN_PACKAGED_RUNTIME_ORIGIN: input.baseUrl,
							KANBAN_PACKAGED_FIXTURE_REPO_PATH: input.fixtureRepoPath,
						}
					: {}),
				...(input.expectedRuntimePid
					? { KANBAN_PACKAGED_RUNTIME_EXPECTED_PID: String(input.expectedRuntimePid) }
					: {}),
				...(input.expectedRuntimeHome ? { KANBAN_PACKAGED_RUNTIME_EXPECTED_HOME: input.expectedRuntimeHome } : {}),
				...(input.liveAssertionsFilePath
					? { KANBAN_PACKAGED_LIVE_ASSERTIONS_FILE: input.liveAssertionsFilePath }
					: {}),
			}),
			timeoutMs: input.timeoutMs,
		},
	);
	const durationMs = Date.now() - startedAt;
	let rawReportText: string | null = null;
	if (existsSync(input.reportFilePath)) {
		try {
			rawReportText = await readFile(input.reportFilePath, "utf8");
		} catch {
			rawReportText = null;
		}
	}
	const summary = parsePlaywrightJsonReportStrict({
		rawReportText,
		stdout: result.stdout,
		stderr: result.stderr,
		exitCode: result.exitCode,
		timedOut: result.timedOut,
		durationMs,
		layer: input.layer,
		minExpectedTests: input.layer === "mock" ? 5 : 1,
	});
	if (input.liveAssertionsFilePath) {
		summary.liveAssertions = await readLiveAssertionsFile(input.liveAssertionsFilePath);
	}
	return summary;
}

async function startStaticPackagedWebUiServer(input: {
	repoRootPath: string;
	nodeBinaryPath: string;
	webUiDir: string;
	startupTimeoutMs?: number;
	inheritProcessGroup?: boolean;
}): Promise<{ origin: string; stop: () => Promise<void> }> {
	const scriptPath = join(input.repoRootPath, "web-ui", "scripts", "serve-packaged-web-ui.mjs");
	const detachedGroup = !input.inheritProcessGroup && process.platform !== "win32";
	const child = spawn(input.nodeBinaryPath, [scriptPath, "--web-ui-dir", input.webUiDir, "--port", "0"], {
		cwd: input.repoRootPath,
		env: {
			PATH: `${dirname(input.nodeBinaryPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
			NO_COLOR: "1",
		},
		detached: detachedGroup,
		stdio: ["ignore", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	try {
		const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
			const timer = setTimeout(() => {
				rejectOrigin(new Error(`启动静态生产前端服务器超时: ${stderr.slice(-400)}`));
			}, input.startupTimeoutMs ?? 10_000);
			timer.unref();

			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
				const line = stdout.split(/\r?\n/u).find((item) => item.trim().startsWith("{"));
				if (!line) return;
				try {
					const parsed = JSON.parse(line) as { origin?: unknown };
					if (typeof parsed.origin === "string" && parsed.origin.startsWith("http://127.0.0.1:")) {
						clearTimeout(timer);
						resolveOrigin(parsed.origin);
					}
				} catch {
					// wait for complete JSON line
				}
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
			});
			child.once("error", (error) => {
				clearTimeout(timer);
				rejectOrigin(error);
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				rejectOrigin(new Error(`静态生产前端服务器提前退出 (${String(code ?? signal)}): ${stderr.slice(-400)}`));
			});
		});

		return {
			origin,
			stop: async () => {
				await terminateChildProcessGracefully(child, 3_000, detachedGroup);
			},
		};
	} catch (error) {
		await terminateChildProcessGracefully(child, 3_000, detachedGroup);
		throw error;
	}
}

async function initializeIsolatedFixtureGitRepo(repoPath: string, nodeBinaryPath: string): Promise<void> {
	await mkdir(repoPath, { recursive: true });
	const gitEnv: NodeJS.ProcessEnv = {
		PATH: `${dirname(nodeBinaryPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
		GIT_AUTHOR_NAME: "Kanban Acceptance",
		GIT_AUTHOR_EMAIL: "acceptance@localhost",
		GIT_COMMITTER_NAME: "Kanban Acceptance",
		GIT_COMMITTER_EMAIL: "acceptance@localhost",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const initResult = await execFileWithTimeout("git", ["init", "-q", "-b", "main"], {
		cwd: repoPath,
		env: gitEnv,
		timeoutMs: 10_000,
	});
	if (initResult.exitCode !== 0) {
		throw new Error(`初始化隔离夹具 git 仓库失败：${initResult.stderr}`);
	}
	const commitResult = await execFileWithTimeout(
		"git",
		["commit", "--allow-empty", "-q", "-m", "fixture initial commit"],
		{
			cwd: repoPath,
			env: gitEnv,
			timeoutMs: 10_000,
		},
	);
	if (commitResult.exitCode !== 0) {
		throw new Error(`创建隔离夹具初始提交失败：${commitResult.stderr}`);
	}
}

async function startIsolatedPackagedRuntimeServer(input: {
	distributionDirectoryPath: string;
	expectedCliEntrypointSha256: string;
	candidateRuntimeRootPath: string;
	nodeBinaryPath: string;
	scratchRootDirectory: string;
	startupTimeoutMs?: number;
	inheritProcessGroup?: boolean;
}): Promise<{
	origin: string;
	pid: number;
	expectedRuntimeHome: string;
	stop: () => Promise<{ exited: boolean; stdout: string; stderr: string }>;
}> {
	const homeDirectory = join(input.scratchRootDirectory, "home");
	const temporaryDirectory = join(input.scratchRootDirectory, "tmp");
	await Promise.all([
		mkdir(homeDirectory, { recursive: true, mode: 0o700 }),
		mkdir(temporaryDirectory, { recursive: true, mode: 0o700 }),
	]);
	const expectedRuntimeHome = join(homeDirectory, ".cline", "kanban");
	const env = buildIsolatedPackagedRuntimeEnvironment({
		scratchRootDirectory: input.scratchRootDirectory,
		nodeBinaryPath: input.nodeBinaryPath,
	});

	// 优先使用被测 dist 同级的真实 node_modules（如密封 release 或标准仓库构建）；
	// 仅当 dist 位于隔离构建目录或已清理 node_modules 的历史归档中时，从被测候选自身的 candidateRuntimeRootPath 构造只读影子视图挂接原生依赖。
	// 注意：Node ESM 会对入口路径做 realpath，因此 dist 必须实体拷贝（优先 CoW），仅 node_modules 可软链。
	let cliEntrypointPath = join(input.distributionDirectoryPath, "cli.js");
	const siblingNodeModules = join(dirname(input.distributionDirectoryPath), "node_modules");
	if (!existsSync(siblingNodeModules)) {
		const candidateNodeModules = join(input.candidateRuntimeRootPath, "node_modules");
		if (existsSync(candidateNodeModules)) {
			const stagedRuntimeRoot = join(input.scratchRootDirectory, "staged-runtime");
			await mkdir(stagedRuntimeRoot, { recursive: true, mode: 0o700 });
			await cp(await realpath(input.distributionDirectoryPath), join(stagedRuntimeRoot, "dist"), {
				recursive: true,
				force: false,
				errorOnExist: true,
				mode: constants.COPYFILE_FICLONE,
			});
			await symlink(await realpath(candidateNodeModules), join(stagedRuntimeRoot, "node_modules"), "dir");
			const candidatePkgJson = join(input.candidateRuntimeRootPath, "package.json");
			if (existsSync(candidatePkgJson)) {
				await copyFile(candidatePkgJson, join(stagedRuntimeRoot, "package.json"));
			}
			cliEntrypointPath = join(stagedRuntimeRoot, "dist", "cli.js");
		}
	}

	const detachedGroup = !input.inheritProcessGroup && process.platform !== "win32";
	const child = spawn(
		input.nodeBinaryPath,
		[cliEntrypointPath, "--host", "127.0.0.1", "--port", "auto", "--no-open", "--skip-shutdown-cleanup"],
		{
			cwd: input.scratchRootDirectory,
			env,
			detached: detachedGroup,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);

	let stdout = "";
	let stderr = "";
	try {
		const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
			const timer = setTimeout(() => {
				rejectOrigin(
					new Error(`隔离真实服务启动超时 (${input.startupTimeoutMs ?? 20_000}ms): ${stderr.slice(-500)}`),
				);
			}, input.startupTimeoutMs ?? 20_000);
			timer.unref();

			child.stdout.on("data", (chunk: Buffer) => {
				stdout = (stdout + chunk.toString("utf8")).slice(-262_144);
				const match = stdout.match(/Cline Kanban running at (http:\/\/127\.0\.0\.1:\d+)\b/u)?.[1];
				if (match) {
					clearTimeout(timer);
					resolveOrigin(match);
				}
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr = (stderr + chunk.toString("utf8")).slice(-262_144);
			});
			child.once("error", (error) => {
				clearTimeout(timer);
				rejectOrigin(error);
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				rejectOrigin(new Error(`隔离真实服务未就绪即退出 (${String(code ?? signal)}): ${stderr.slice(-500)}`));
			});
		});

		// 立即核验实际监听服务的 PID、入口摘要、隔离 HOME 与监听端口，严禁连到非隔离实例。
		const diagnosticsRes = await fetch(`${origin}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`, {
			signal: AbortSignal.timeout(5_000),
		});
		if (!diagnosticsRes.ok) {
			throw new Error(`隔离真实服务身份诊断返回 ${diagnosticsRes.status}`);
		}
		const diagData = isolatedRuntimeDiagnosticsSchema.parse(await diagnosticsRes.json()).result.data;
		if (
			diagData.runtimeProcessId !== child.pid ||
			diagData.runtimeLoadedEntrypointSha256 !== input.expectedCliEntrypointSha256 ||
			diagData.runtimeIdentity.runtimeHomeDirectoryPath !== expectedRuntimeHome ||
			diagData.runtimeIdentity.runtimePort !== Number(new URL(origin).port)
		) {
			throw new Error(
				`隔离真实服务身份核验失败（expectedPid=${String(child.pid)}, actualPid=${diagData.runtimeProcessId}, actualHome=${diagData.runtimeIdentity.runtimeHomeDirectoryPath}）`,
			);
		}

		return {
			origin,
			pid: child.pid ?? 0,
			expectedRuntimeHome,
			stop: async () => {
				const exited = await terminateChildProcessGracefully(child, 5_000, detachedGroup);
				return { exited, stdout, stderr };
			},
		};
	} catch (error) {
		await terminateChildProcessGracefully(child, 5_000, detachedGroup);
		throw error;
	}
}

/**
 * 2A 无头协议冒烟兜底（仅在显式配置无浏览器节点策略、Layer A 精确复用且该产物无未解决浏览器失败时允许）：
 * 验证隔离真实服务首页 200、真实前端入口 JS 200、真实 tRPC 建项目与建卡（严格等待并核验返回 cardId），
 * 以及真实 WS 首帧快照 + 含该新建任务卡的实时 `state_delta_v2` 推送。绝不伪造浏览器通过。
 */
export async function runHeadlessIsolatedRuntimeProtocolSmoke(input: {
	origin: string;
	fixtureRepoPath: string;
}): Promise<{
	ok: boolean;
	durationMs: number;
	diagnosticCode: PackagedBrowserAcceptanceDiagnosticCode | null;
	failureSummary: string | null;
}> {
	const startedAt = Date.now();
	try {
		const homeRes = await fetch(input.origin, { signal: AbortSignal.timeout(5_000) });
		if (!homeRes.ok) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "assets_load_failed",
				failureSummary: `首页返回 ${homeRes.status}`,
			};
		}
		const html = await homeRes.text();
		const scriptAssetMatch = html.match(/src="(\/assets\/[^"]+\.js)"/u)?.[1];
		if (!scriptAssetMatch) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "assets_load_failed",
				failureSummary: "首页 HTML 缺少生产入口 JS 资产引用",
			};
		}
		const assetRes = await fetch(`${input.origin}${scriptAssetMatch}`, { signal: AbortSignal.timeout(5_000) });
		if (!assetRes.ok) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "assets_load_failed",
				failureSummary: `入口 JS ${scriptAssetMatch} 返回 ${assetRes.status}`,
			};
		}

		const previewUrl = `${input.origin}/api/trpc/projects.previewAdd?input=${encodeURIComponent(
			JSON.stringify({ path: input.fixtureRepoPath }),
		)}`;
		const previewRes = await fetch(previewUrl, { signal: AbortSignal.timeout(8_000) });
		if (!previewRes.ok) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "runtime_isolation_boot_failed",
				failureSummary: `projects.previewAdd 返回 ${previewRes.status}`,
			};
		}
		const previewJson = (await previewRes.json()) as {
			result?: { data?: { path?: string; previewFingerprint?: string } };
		};
		const previewFingerprint = previewJson.result?.data?.previewFingerprint;
		const canonicalFixturePath = previewJson.result?.data?.path;
		if (!previewFingerprint || !canonicalFixturePath) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "runtime_isolation_boot_failed",
				failureSummary: "projects.previewAdd 未返回完整规范路径或 previewFingerprint",
			};
		}

		const addProjectRes = await fetch(`${input.origin}/api/trpc/projects.add`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				path: canonicalFixturePath,
				previewFingerprint,
				authorization: {
					userQuote: "isolated packaged headless protocol fallback fixture",
					sourceReference: "packaged-browser-acceptance:headless-protocol-fallback",
				},
			}),
			signal: AbortSignal.timeout(8_000),
		});
		if (!addProjectRes.ok) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "runtime_isolation_boot_failed",
				failureSummary: `projects.add 返回 ${addProjectRes.status}`,
			};
		}
		const addProjectJson = (await addProjectRes.json()) as {
			result?: { data?: { ok?: boolean; project?: { id?: string } } };
		};
		const projectId = addProjectJson.result?.data?.project?.id;
		if (!addProjectJson.result?.data?.ok || !projectId) {
			return {
				ok: false,
				durationMs: Date.now() - startedAt,
				diagnosticCode: "runtime_isolation_boot_failed",
				failureSummary: "projects.add 未返回有效项目 ID",
			};
		}

		const wsOrigin = input.origin.replace(/^http:/u, "ws:");
		const wsUrl = `${wsOrigin}/api/runtime/ws?stateProtocolVersion=2&workspaceId=${encodeURIComponent(projectId)}`;
		const markerTitle = `Headless protocol fallback card ${randomUUID().slice(0, 8)}`;

		await new Promise<void>((resolveWs, rejectWs) => {
			const ws = new WebSocket(wsUrl);
			let gotSnapshot = false;
			let createdCardId: string | null = null;
			const bufferedDeltas: string[] = [];
			let settled = false;

			const finish = (error?: Error) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				try {
					ws.close();
				} catch {
					// ignore
				}
				if (error) rejectWs(error);
				else resolveWs();
			};

			const checkMatchedDelta = () => {
				const targetCardId = createdCardId;
				if (!targetCardId) return;
				if (bufferedDeltas.some((raw) => raw.includes(markerTitle) && raw.includes(targetCardId))) {
					finish();
				}
			};

			const timer = setTimeout(() => {
				finish(new Error("无头协议冒烟等待 WS 首帧或匹配新建任务的实时增量推送超时"));
			}, 10_000);
			timer.unref();

			ws.addEventListener("message", (event) => {
				const text = typeof event.data === "string" ? event.data : String(event.data);
				try {
					const parsed = JSON.parse(text) as { type?: string };
					if (parsed.type === "state_snapshot_v2" && !gotSnapshot) {
						gotSnapshot = true;
						void (async () => {
							const createRes = await fetch(`${input.origin}/api/trpc/workspace.addBacklogTask`, {
								method: "POST",
								headers: {
									"content-type": "application/json",
									"x-kanban-workspace-id": projectId,
								},
								body: JSON.stringify({
									title: markerTitle,
									prompt: "Headless protocol smoke",
								}),
								signal: AbortSignal.timeout(8_000),
							});
							if (!createRes.ok) {
								finish(new Error(`workspace.addBacklogTask 返回 ${createRes.status}`));
								return;
							}
							const createJson = (await createRes.json()) as {
								result?: { data?: { taskId?: string } };
							};
							const cardId = createJson.result?.data?.taskId;
							if (!cardId) {
								finish(new Error("workspace.addBacklogTask 未返回有效 taskId"));
								return;
							}
							createdCardId = cardId;
							checkMatchedDelta();
						})().catch((error) => {
							finish(error instanceof Error ? error : new Error(String(error)));
						});
					} else if (gotSnapshot && parsed.type === "state_delta_v2") {
						bufferedDeltas.push(text);
						checkMatchedDelta();
					}
				} catch {
					// ignore malformed frame
				}
			});
			ws.addEventListener("error", () => {
				finish(new Error("无头协议冒烟 WS 连接错误"));
			});
		});

		return { ok: true, durationMs: Date.now() - startedAt, diagnosticCode: null, failureSummary: null };
	} catch (error) {
		return {
			ok: false,
			durationMs: Date.now() - startedAt,
			diagnosticCode: "realtime_update_failed",
			failureSummary: error instanceof Error ? error.message : String(error),
		};
	}
}

export async function runOrReusePackagedBrowserAcceptance(
	options: RunPackagedBrowserAcceptanceOptions,
): Promise<RunPackagedBrowserAcceptanceResult> {
	const startedAtIso = new Date().toISOString();
	const receiptId = `pba-${Date.now()}-${randomUUID().slice(0, 8)}`;
	const repoRootPath = resolve(options.repoRootPath);
	const candidateRuntimeRootPath = options.candidateRuntimeRootPath
		? resolve(options.candidateRuntimeRootPath)
		: repoRootPath;
	const inheritProcessGroup =
		options.inheritProcessGroup === true ||
		isTruthyEnv((options.env ?? process.env).KANBAN_PACKAGED_BROWSER_INHERIT_PROCESS_GROUP);
	const nodeBinaryPath = options.nodeBinaryPath ?? process.execPath;
	const env = options.env ?? process.env;
	const allowReuse = options.allowReuse !== false;
	const allowHeadlessFallback = options.allowHeadlessProtocolFallbackWhenLayerAReused === true;

	const appVersion = await readAppVersionFromRepoOrDistribution(candidateRuntimeRootPath);
	const measuredArtifact = await fingerprintPackagedDistributionForBrowserAcceptance(
		options.distributionDirectoryPath,
		appVersion,
	);
	const artifactIdentity: PackagedBrowserAcceptanceArtifactIdentity = {
		distributionSha256: measuredArtifact.distributionSha256,
		runtimeDistributionSha256: measuredArtifact.runtimeDistributionSha256,
		webUiRuntimeAssetsSha256: measuredArtifact.webUiRuntimeAssetsSha256,
		cliEntrypointSha256: measuredArtifact.cliEntrypointSha256,
		appVersion: measuredArtifact.appVersion,
	};

	// 仅当被测 dist 位于当前仓库根目录内（或调用方显式传入 sourceIdentityOverride）时才绑定仓库源码身份，
	// 防止对外部归档 dist 执行校验时误借 cwd 的 HEAD。
	const resolvedRepoRealpath = existsSync(repoRootPath) ? await realpath(repoRootPath) : repoRootPath;
	const distInsideRepo = isPathInsideDirectory(measuredArtifact.distributionDirectoryPath, resolvedRepoRealpath);
	const sourceIdentity =
		options.sourceIdentityOverride !== undefined
			? options.sourceIdentityOverride
			: distInsideRepo
				? resolveCleanGitSourceIdentity(repoRootPath, env)
				: null;

	const specFingerprintSha256 = await computePackagedBrowserSpecFingerprintSha256(repoRootPath);

	const reuseEvaluation = allowReuse
		? await discoverAndEvaluatePackagedBrowserAcceptanceReuse({
				artifactIdentity,
				sourceIdentity,
				expectedSpecFingerprintSha256: specFingerprintSha256,
				additionalReceiptFilePaths: options.trustedReceiptFilePaths,
				storeDirectory: options.receiptStoreDirectory,
				env,
			})
		: {
				reusableLayerA: null,
				reusableLayerB: null,
				blockedLayerAByNewerFailure: false,
				blockedLayerBByNewerFailure: false,
				hasUnresolvedBrowserFailureForArtifact: false,
				corruptedReceiptCount: 0,
				reason: "显式禁用复用 (--no-reuse)",
			};

	const reusedLayerACandidate = reuseEvaluation.reusableLayerA;
	const reusedLayerBCandidate = reuseEvaluation.reusableLayerB;
	const reusedLayerA = reusedLayerACandidate !== null;
	const reusedLayerB = reusedLayerBCandidate !== null;

	// 两者均精确命中可信实测回执：0 秒复用直接返回，不拉起浏览器。
	if (reusedLayerACandidate && reusedLayerBCandidate) {
		const layerASource = reusedLayerACandidate.receipt;
		const layerBSource = reusedLayerBCandidate.receipt;
		const concludedAtIso = new Date().toISOString();
		const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
			kind: "cline-kanban-packaged-browser-acceptance-receipt",
			schemaVersion: 1,
			receiptId,
			sourceIdentity,
			artifactIdentity,
			producer: {
				producerKind: options.producerKind ?? "manual-cli",
				producerRunId: options.producerRunId ?? null,
				machineId: options.machineId ?? null,
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeVersion: process.version,
				nodeModulesAbi: process.versions.modules,
				browserEngine: "chromium",
				browserVersion: layerBSource.producer.browserVersion ?? layerASource.producer.browserVersion,
				playwrightVersion: layerBSource.producer.playwrightVersion,
			},
			checks: {
				mockPackagedE2e: {
					status: "reused",
					specFingerprintSha256,
					passedCount: layerASource.checks.mockPackagedE2e.passedCount,
					failedCount: 0,
					durationMs: 0,
					diagnosticCode: null,
					reusedFromReceiptId: layerASource.receiptId,
				},
				isolatedRealRuntimeSmoke: {
					status: "reused",
					specFingerprintSha256,
					durationMs: 0,
					assertions: layerBSource.checks.isolatedRealRuntimeSmoke.assertions,
					diagnosticCode: null,
					reusedFromReceiptId: layerBSource.receiptId,
				},
			},
			overallStatus: "passed",
			failureSummary: null,
			startedAtIso,
			concludedAtIso,
		});
		const written = await writePackagedBrowserAcceptanceReceipt({
			receipt,
			storeDirectory: options.receiptStoreDirectory,
			explicitOutputPath: options.explicitReceiptOutputPath,
			env,
		});
		return {
			receipt,
			storeReceiptPath: written.storeReceiptPath,
			explicitOutputPath: written.explicitOutputPath,
			reusedLayerA: true,
			reusedLayerB: true,
		};
	}

	// 需要真实执行至少一层：先做可诊断的环境与浏览器预检。
	const preflight = options.preflightOverride
		? await options.preflightOverride()
		: await preflightPackagedBrowserEnvironment({
				repoRootPath,
				nodeBinaryPath,
				env,
			});

	if (!preflight.ok) {
		// 2A 严格降级资格：必须显式开启策略 + Layer A 命中可信完整通过回执 + 该产物无任何未解决真实浏览器失败 + 非沙箱阻断。
		const canUseHeadlessFallback =
			allowHeadlessFallback &&
			reusedLayerACandidate !== null &&
			!reuseEvaluation.hasUnresolvedBrowserFailureForArtifact &&
			preflight.diagnosticCode !== "sandbox_blocked" &&
			(preflight.diagnosticCode === "browser_binary_missing" ||
				preflight.diagnosticCode === "browser_launch_unsupported" ||
				preflight.diagnosticCode === "playwright_package_missing");

		if (canUseHeadlessFallback && reusedLayerACandidate) {
			const fallbackScratch = await mkdtemp(
				join(options.diagnosticsRootDirectory ?? tmpdir(), "kanban-pba-headless-"),
			);
			let runtimeHandle: Awaited<ReturnType<typeof startIsolatedPackagedRuntimeServer>> | null = null;
			const fallbackStartedAt = Date.now();
			let passedFallback = false;
			let fallbackDiagnosticCode: PackagedBrowserAcceptanceDiagnosticCode | null = preflight.diagnosticCode;
			let fallbackFailureSummary: string | null = null;
			let fallbackDurationMs = 0;
			try {
				const fixtureRepoPath = join(fallbackScratch, "fixture-repo");
				await initializeIsolatedFixtureGitRepo(fixtureRepoPath, nodeBinaryPath);
				runtimeHandle = await startIsolatedPackagedRuntimeServer({
					distributionDirectoryPath: measuredArtifact.distributionDirectoryPath,
					expectedCliEntrypointSha256: measuredArtifact.cliEntrypointSha256,
					candidateRuntimeRootPath,
					nodeBinaryPath,
					scratchRootDirectory: fallbackScratch,
					inheritProcessGroup,
				});
				const protocolSmoke = await runHeadlessIsolatedRuntimeProtocolSmoke({
					origin: runtimeHandle.origin,
					fixtureRepoPath,
				});
				const stopResult = await runtimeHandle.stop();
				runtimeHandle = null;
				fallbackDurationMs = protocolSmoke.durationMs;
				passedFallback = protocolSmoke.ok && stopResult.exited;
				if (!passedFallback) {
					fallbackDiagnosticCode =
						protocolSmoke.diagnosticCode ??
						(stopResult.exited ? "realtime_update_failed" : "runtime_isolation_boot_failed");
					fallbackFailureSummary =
						protocolSmoke.failureSummary ??
						(!stopResult.exited ? "隔离真实服务未在超时内退出" : "无头协议冒烟失败");
				}
			} catch (error) {
				fallbackDurationMs = Date.now() - fallbackStartedAt;
				passedFallback = false;
				fallbackDiagnosticCode = "runtime_isolation_boot_failed";
				fallbackFailureSummary = error instanceof Error ? error.message : String(error);
			} finally {
				if (runtimeHandle) {
					await runtimeHandle.stop();
				}
				await rm(fallbackScratch, { recursive: true, force: true });
			}

			const layerASource = reusedLayerACandidate.receipt;
			const concludedAtIso = new Date().toISOString();
			const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
				kind: "cline-kanban-packaged-browser-acceptance-receipt",
				schemaVersion: 1,
				receiptId,
				sourceIdentity,
				artifactIdentity,
				producer: {
					producerKind: options.producerKind ?? "manual-cli",
					producerRunId: options.producerRunId ?? null,
					machineId: options.machineId ?? null,
					osPlatform: process.platform,
					cpuArch: process.arch,
					nodeVersion: process.version,
					nodeModulesAbi: process.versions.modules,
					browserEngine: "chromium",
					browserVersion: null,
					playwrightVersion: preflight.playwrightVersion,
				},
				checks: {
					mockPackagedE2e: {
						status: "reused",
						specFingerprintSha256,
						passedCount: layerASource.checks.mockPackagedE2e.passedCount,
						failedCount: 0,
						durationMs: 0,
						diagnosticCode: null,
						reusedFromReceiptId: layerASource.receiptId,
					},
					isolatedRealRuntimeSmoke: {
						status: passedFallback ? "headless_protocol_fallback" : "failed",
						specFingerprintSha256,
						durationMs: fallbackDurationMs,
						assertions: {
							assetsHealthy: passedFallback,
							zeroErrorBoundary: false,
							zeroPageErrors: false,
							initialSnapshotLoaded: passedFallback,
							liveDeltaUpdated: passedFallback,
							postReloadLiveDeltaUpdated: false,
						},
						diagnosticCode: fallbackDiagnosticCode,
						reusedFromReceiptId: null,
					},
				},
				overallStatus: passedFallback ? "passed" : "failed",
				failureSummary: passedFallback ? null : fallbackFailureSummary,
				startedAtIso,
				concludedAtIso,
			});
			const written = await writePackagedBrowserAcceptanceReceipt({
				receipt,
				storeDirectory: options.receiptStoreDirectory,
				explicitOutputPath: options.explicitReceiptOutputPath,
				env,
			});
			return {
				receipt,
				storeReceiptPath: written.storeReceiptPath,
				explicitOutputPath: written.explicitOutputPath,
				reusedLayerA: true,
				reusedLayerB: false,
			};
		}

		// 默认 fail-closed：返回 environment_blocked，绝不虚报成功。
		const concludedAtIso = new Date().toISOString();
		const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
			kind: "cline-kanban-packaged-browser-acceptance-receipt",
			schemaVersion: 1,
			receiptId,
			sourceIdentity,
			artifactIdentity,
			producer: {
				producerKind: options.producerKind ?? "manual-cli",
				producerRunId: options.producerRunId ?? null,
				machineId: options.machineId ?? null,
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeVersion: process.version,
				nodeModulesAbi: process.versions.modules,
				browserEngine: "chromium",
				browserVersion: null,
				playwrightVersion: preflight.playwrightVersion,
			},
			checks: {
				mockPackagedE2e: reusedLayerACandidate
					? {
							status: "reused",
							specFingerprintSha256,
							passedCount: reusedLayerACandidate.receipt.checks.mockPackagedE2e.passedCount,
							failedCount: 0,
							durationMs: 0,
							diagnosticCode: null,
							reusedFromReceiptId: reusedLayerACandidate.receipt.receiptId,
						}
					: {
							status: "environment_blocked",
							specFingerprintSha256,
							passedCount: 0,
							failedCount: 0,
							durationMs: 0,
							diagnosticCode: preflight.diagnosticCode ?? "browser_launch_unsupported",
							reusedFromReceiptId: null,
						},
				isolatedRealRuntimeSmoke: {
					status: "environment_blocked",
					specFingerprintSha256,
					durationMs: 0,
					assertions: { ...DEFAULT_FALSE_LIVE_ASSERTIONS },
					diagnosticCode: preflight.diagnosticCode ?? "browser_launch_unsupported",
					reusedFromReceiptId: null,
				},
			},
			overallStatus: "environment_blocked",
			failureSummary: preflight.message ?? "浏览器验收环境不满足要求",
			startedAtIso,
			concludedAtIso,
		});
		const written = await writePackagedBrowserAcceptanceReceipt({
			receipt,
			storeDirectory: options.receiptStoreDirectory,
			explicitOutputPath: options.explicitReceiptOutputPath,
			env,
		});
		return {
			receipt,
			storeReceiptPath: written.storeReceiptPath,
			explicitOutputPath: written.explicitOutputPath,
			reusedLayerA,
			reusedLayerB: false,
		};
	}

	const scratchRoot = await mkdtemp(join(options.diagnosticsRootDirectory ?? tmpdir(), "kanban-pba-run-"));
	let keepDiagnostics = false;
	try {
		// 1. 执行 Layer A（若未复用）
		let mockCheck: PackagedBrowserAcceptanceReceipt["checks"]["mockPackagedE2e"];
		const failureSummaries: string[] = [];
		if (reusedLayerACandidate) {
			const source = reusedLayerACandidate.receipt;
			mockCheck = {
				status: "reused",
				specFingerprintSha256,
				passedCount: source.checks.mockPackagedE2e.passedCount,
				failedCount: 0,
				durationMs: 0,
				diagnosticCode: null,
				reusedFromReceiptId: source.receiptId,
			};
		} else {
			const mockStartedAt = Date.now();
			let staticServer: Awaited<ReturnType<typeof startStaticPackagedWebUiServer>> | null = null;
			try {
				staticServer = await startStaticPackagedWebUiServer({
					repoRootPath,
					nodeBinaryPath,
					webUiDir: join(measuredArtifact.distributionDirectoryPath, "web-ui"),
					inheritProcessGroup,
				});
				const summary = options.layerExecutionOverride
					? await options.layerExecutionOverride("mock", { baseUrl: staticServer.origin })
					: await runPlaywrightPackagedLayer({
							repoRootPath,
							nodeBinaryPath,
							layer: "mock",
							baseUrl: staticServer.origin,
							outputDir: join(scratchRoot, "pw-mock-output"),
							reportFilePath: join(scratchRoot, "pw-mock-report.json"),
							timeoutMs: 45_000,
							env,
						});
				const isEnvBlocked =
					!summary.passed &&
					summary.diagnosticCode !== null &&
					ENVIRONMENT_BLOCKED_DIAGNOSTIC_CODES.has(summary.diagnosticCode);
				mockCheck = {
					status: summary.passed ? "passed" : isEnvBlocked ? "environment_blocked" : "failed",
					specFingerprintSha256,
					passedCount: summary.passedCount,
					failedCount: isEnvBlocked ? 0 : summary.failedCount,
					durationMs: summary.durationMs,
					diagnosticCode: summary.diagnosticCode,
					reusedFromReceiptId: null,
				};
				if (!summary.passed && summary.failureSummary) {
					keepDiagnostics = true;
					failureSummaries.push(`[Layer A] ${summary.failureSummary}`);
				}
			} catch (error) {
				keepDiagnostics = true;
				const message = error instanceof Error ? error.message : String(error);
				mockCheck = {
					status: "failed",
					specFingerprintSha256,
					passedCount: 0,
					failedCount: 1,
					durationMs: Date.now() - mockStartedAt,
					diagnosticCode: "runtime_isolation_boot_failed",
					reusedFromReceiptId: null,
				};
				failureSummaries.push(`[Layer A boot] ${message}`);
			} finally {
				if (staticServer) {
					await staticServer.stop();
				}
			}
		}

		// 2. 执行 Layer B（若未复用且 Layer A 已通过或复用）
		let liveCheck: PackagedBrowserAcceptanceReceipt["checks"]["isolatedRealRuntimeSmoke"];
		if (reusedLayerBCandidate) {
			const source = reusedLayerBCandidate.receipt;
			liveCheck = {
				status: "reused",
				specFingerprintSha256,
				durationMs: 0,
				assertions: source.checks.isolatedRealRuntimeSmoke.assertions,
				diagnosticCode: null,
				reusedFromReceiptId: source.receiptId,
			};
		} else if (mockCheck.status !== "passed" && mockCheck.status !== "reused") {
			liveCheck = {
				status: mockCheck.status === "environment_blocked" ? "environment_blocked" : "not_run",
				specFingerprintSha256,
				durationMs: 0,
				assertions: { ...DEFAULT_FALSE_LIVE_ASSERTIONS },
				diagnosticCode: mockCheck.status === "environment_blocked" ? mockCheck.diagnosticCode : null,
				reusedFromReceiptId: null,
			};
		} else {
			const liveStartedAt = Date.now();
			const liveScratch = join(scratchRoot, "live-runtime");
			const fixtureRepoPath = join(liveScratch, "fixture-repo");
			const liveAssertionsFilePath = join(scratchRoot, "pw-live-assertions.json");
			let runtimeHandle: Awaited<ReturnType<typeof startIsolatedPackagedRuntimeServer>> | null = null;
			try {
				await initializeIsolatedFixtureGitRepo(fixtureRepoPath, nodeBinaryPath);
				runtimeHandle = await startIsolatedPackagedRuntimeServer({
					distributionDirectoryPath: measuredArtifact.distributionDirectoryPath,
					expectedCliEntrypointSha256: measuredArtifact.cliEntrypointSha256,
					candidateRuntimeRootPath,
					nodeBinaryPath,
					scratchRootDirectory: liveScratch,
					inheritProcessGroup,
				});
				const summary = options.layerExecutionOverride
					? await options.layerExecutionOverride("live", { baseUrl: runtimeHandle.origin })
					: await runPlaywrightPackagedLayer({
							repoRootPath,
							nodeBinaryPath,
							layer: "live",
							baseUrl: runtimeHandle.origin,
							fixtureRepoPath,
							expectedRuntimePid: runtimeHandle.pid,
							expectedRuntimeHome: runtimeHandle.expectedRuntimeHome,
							outputDir: join(scratchRoot, "pw-live-output"),
							reportFilePath: join(scratchRoot, "pw-live-report.json"),
							liveAssertionsFilePath,
							timeoutMs: 45_000,
							env,
						});
				const stopResult = await runtimeHandle.stop();
				runtimeHandle = null;

				const isEnvBlocked =
					!summary.passed &&
					summary.diagnosticCode !== null &&
					ENVIRONMENT_BLOCKED_DIAGNOSTIC_CODES.has(summary.diagnosticCode);
				const livePassed = summary.passed && stopResult.exited;
				const recordedAssertions: LiveSmokeAssertionsSnapshot = summary.liveAssertions ?? {
					assetsHealthy: livePassed,
					zeroErrorBoundary: livePassed,
					zeroPageErrors: livePassed,
					initialSnapshotLoaded: livePassed,
					liveDeltaUpdated: livePassed,
					postReloadLiveDeltaUpdated: livePassed,
				};
				liveCheck = {
					status: livePassed ? "passed" : isEnvBlocked ? "environment_blocked" : "failed",
					specFingerprintSha256,
					durationMs: Date.now() - liveStartedAt,
					assertions: recordedAssertions,
					diagnosticCode: livePassed
						? null
						: (summary.diagnosticCode ??
							(stopResult.exited ? "unknown_failure" : "runtime_isolation_boot_failed")),
					reusedFromReceiptId: null,
				};
				if (!livePassed) {
					keepDiagnostics = true;
					failureSummaries.push(
						`[Layer B] ${summary.failureSummary ?? (!stopResult.exited ? "隔离真实服务未能在超时内退出" : "实时冒烟失败")}`,
					);
				}
			} catch (error) {
				keepDiagnostics = true;
				const message = error instanceof Error ? error.message : String(error);
				liveCheck = {
					status: "failed",
					specFingerprintSha256,
					durationMs: Date.now() - liveStartedAt,
					assertions: { ...DEFAULT_FALSE_LIVE_ASSERTIONS },
					diagnosticCode: "runtime_isolation_boot_failed",
					reusedFromReceiptId: null,
				};
				failureSummaries.push(`[Layer B boot] ${message}`);
			} finally {
				if (runtimeHandle) {
					await runtimeHandle.stop();
				}
				// 始终清理庞大的影子 dist 拷贝（几十 MB），即使失败保留诊断截图与报告也不留冗余产物副本。
				await rm(join(liveScratch, "staged-runtime"), { recursive: true, force: true });
			}
		}

		const overallStatus: PackagedBrowserAcceptanceReceipt["overallStatus"] =
			(mockCheck.status === "passed" || mockCheck.status === "reused") &&
			(liveCheck.status === "passed" || liveCheck.status === "reused")
				? "passed"
				: mockCheck.status === "environment_blocked" || liveCheck.status === "environment_blocked"
					? "environment_blocked"
					: "failed";
		const concludedAtIso = new Date().toISOString();
		const diagnosticsNote = keepDiagnostics ? `\n[diagnosticsDir] ${scratchRoot}` : "";

		const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
			kind: "cline-kanban-packaged-browser-acceptance-receipt",
			schemaVersion: 1,
			receiptId,
			sourceIdentity,
			artifactIdentity,
			producer: {
				producerKind: options.producerKind ?? "manual-cli",
				producerRunId: options.producerRunId ?? null,
				machineId: options.machineId ?? null,
				osPlatform: process.platform,
				cpuArch: process.arch,
				nodeVersion: process.version,
				nodeModulesAbi: process.versions.modules,
				browserEngine: "chromium",
				browserVersion: preflight.browserVersion,
				playwrightVersion: preflight.playwrightVersion,
			},
			checks: {
				mockPackagedE2e: mockCheck,
				isolatedRealRuntimeSmoke: liveCheck,
			},
			overallStatus,
			failureSummary:
				overallStatus === "passed" ? null : `${failureSummaries.join("\n")}${diagnosticsNote}`.slice(0, 1500),
			startedAtIso,
			concludedAtIso,
		});

		const written = await writePackagedBrowserAcceptanceReceipt({
			receipt,
			storeDirectory: options.receiptStoreDirectory,
			explicitOutputPath: options.explicitReceiptOutputPath,
			env,
		});

		return {
			receipt,
			storeReceiptPath: written.storeReceiptPath,
			explicitOutputPath: written.explicitOutputPath,
			reusedLayerA,
			reusedLayerB,
		};
	} finally {
		if (!keepDiagnostics) {
			await rm(scratchRoot, { recursive: true, force: true });
		}
	}
}
