import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { readIdleDispatchPolicyFromRepo } from "../src/mainline-test-train/base-branch-sync-validation-planner";
import {
	isLaunchdMainlineTrainAgentLoaded,
	MAINLINE_TRAIN_LAUNCHD_LABEL,
	resolveCanonicalMainRepositoryRoot,
} from "../src/mainline-test-train/mainline-test-train-debounced-trigger";
import { resolveMainlineTestTrainRepoStateDirectory } from "../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	formatNativeRuntimeAbiFailureMessage,
	probeExternalNodeExecutableAbi,
} from "../src/mainline-test-train/native-runtime-abi-guard";
import { resolveGitCommonDirectory } from "../src/validation-cache/shared-validation-receipt-store";

export interface MainlineTrainLaunchdPlistConfig {
	label: string;
	nodeExecutablePath: string;
	mainRepositoryRoot: string;
	gitCommonDirectory: string;
	baseRef: string;
	userHome: string;
	stdoutLogPath: string;
	stderrLogPath: string;
	startIntervalSeconds: number;
	throttleIntervalSeconds: number;
	nice: number;
}

function xmlEscape(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

/**
 * 构建 macOS launchd LaunchAgent plist XML：
 * - ProgramArguments 含 --import tsx 与主仓库脚本路径；
 * - WorkingDirectory 固定到主仓库根；
 * - PATH 强制将已验证 Node 22 bin 排在 ~/.local/bin 与 /opt/homebrew/bin 之前（既防回落系统 Node 24 又保留 ~/.local/bin 中的 tmux/CLI 与 Homebrew 工具）；
 * - WatchPaths 覆盖 logs/refs/heads/<baseRef>、refs/heads 与 packed-refs；
 * - StartInterval 默认 300s（每 5 分钟轻量巡检捕获系统空闲窗，入口快速短路零负担）；
 * - ProcessType 固定为 Standard 且不启用 LowPriorityIO，仅通过 Nice 温和让出前台交互资源：
 *   macOS Apple Silicon 下 ProcessType=Background 会对整棵进程树施加 PRIO_DARWIN_BG 并钉死在 E-cores，
 *   导致类型检查/测试降速 3–10×、进程树 CPU 预算膨胀 3× 以上并诱发大批超时与归因误报。
 */
export function renderMainlineTrainLaunchdPlistXml(config: MainlineTrainLaunchdPlistConfig): string {
	const nodeBinDir = dirname(resolve(config.nodeExecutablePath));
	const userLocalBinDir = join(resolve(config.userHome), ".local", "bin");
	const pathEntries = [
		nodeBinDir,
		userLocalBinDir,
		"/opt/homebrew/bin",
		"/usr/local/bin",
		"/usr/bin",
		"/bin",
		"/usr/sbin",
		"/sbin",
	];
	const effectivePath = [...new Set(pathEntries)].join(":");
	const triggerScriptPath = join(
		resolve(config.mainRepositoryRoot),
		"scripts",
		"trigger-mainline-test-train-debounced.ts",
	);
	const watchPaths = [
		join(resolve(config.gitCommonDirectory), "logs", "refs", "heads", config.baseRef),
		join(resolve(config.gitCommonDirectory), "refs", "heads"),
		join(resolve(config.gitCommonDirectory), "packed-refs"),
	];

	const programArguments = [
		resolve(config.nodeExecutablePath),
		"--import",
		"tsx",
		triggerScriptPath,
		"--base-ref",
		config.baseRef,
		"--reason",
		"launchd-watchpaths",
	];

	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
		'<plist version="1.0">',
		"<dict>",
		"\t<key>Label</key>",
		`\t<string>${xmlEscape(config.label)}</string>`,
		"\t<key>ProgramArguments</key>",
		"\t<array>",
		...programArguments.map((arg) => `\t\t<string>${xmlEscape(arg)}</string>`),
		"\t</array>",
		"\t<key>WorkingDirectory</key>",
		`\t<string>${xmlEscape(resolve(config.mainRepositoryRoot))}</string>`,
		"\t<key>EnvironmentVariables</key>",
		"\t<dict>",
		"\t\t<key>HOME</key>",
		`\t\t<string>${xmlEscape(resolve(config.userHome))}</string>`,
		"\t\t<key>PATH</key>",
		`\t\t<string>${xmlEscape(effectivePath)}</string>`,
		"\t</dict>",
		"\t<key>WatchPaths</key>",
		"\t<array>",
		...watchPaths.map((watchPath) => `\t\t<string>${xmlEscape(watchPath)}</string>`),
		"\t</array>",
		"\t<key>StartInterval</key>",
		`\t<integer>${Math.max(60, Math.round(config.startIntervalSeconds))}</integer>`,
		"\t<key>ThrottleInterval</key>",
		`\t<integer>${Math.max(5, Math.round(config.throttleIntervalSeconds))}</integer>`,
		"\t<key>ProcessType</key>",
		"\t<string>Standard</string>",
		"\t<key>Nice</key>",
		`\t<integer>${Math.round(config.nice)}</integer>`,
		"\t<key>StandardOutPath</key>",
		`\t<string>${xmlEscape(resolve(config.stdoutLogPath))}</string>`,
		"\t<key>StandardErrorPath</key>",
		`\t<string>${xmlEscape(resolve(config.stderrLogPath))}</string>`,
		"</dict>",
		"</plist>",
		"",
	].join("\n");
}

function getPlistInstallPath(userHome: string, label: string): string {
	return join(resolve(userHome), "Library", "LaunchAgents", `${label}.plist`);
}

interface LaunchdCliArgs {
	help: boolean;
	action: "render" | "install" | "uninstall" | "status";
	baseRef: string;
	label: string;
	startIntervalSeconds: number;
	explicitStartInterval: boolean;
	nodeExecutablePath: string | null;
}

const DEFAULT_LAUNCHD_START_INTERVAL_SECONDS = 300;

const USAGE_TEXT =
	"用法：node --import tsx scripts/install-mainline-test-train-launchd.ts <render|install|uninstall|status> [--base-ref main] [--label <id>] [--start-interval 300] [--node-executable <path>]\n";

function requireNextValue(argv: readonly string[], index: number, flagName: string): string {
	const next = argv[index + 1]?.trim();
	if (!next || next.startsWith("--")) {
		throw new Error(`参数 ${flagName} 缺少必填值`);
	}
	return next;
}

function parseStartInterval(raw: string): number {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error("--start-interval 不能为空，需要不小于 60 的数字");
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 60) {
		throw new Error(`--start-interval 需要不小于 60 的数字，收到：${raw}`);
	}
	return parsed;
}

export function parseLaunchdCliArgs(argv: readonly string[]): LaunchdCliArgs {
	const rawAction = argv[0];
	const hasExplicitAction =
		rawAction === "render" || rawAction === "install" || rawAction === "uninstall" || rawAction === "status";
	if (rawAction && !rawAction.startsWith("-") && !hasExplicitAction) {
		throw new Error(`未知子命令：${rawAction}（支持 render | install | uninstall | status）`);
	}

	const action: LaunchdCliArgs["action"] = hasExplicitAction ? rawAction : "render";
	const startIndex = hasExplicitAction ? 1 : 0;

	const parsed: LaunchdCliArgs = {
		help: false,
		action,
		baseRef: "main",
		label: MAINLINE_TRAIN_LAUNCHD_LABEL,
		startIntervalSeconds: DEFAULT_LAUNCHD_START_INTERVAL_SECONDS,
		explicitStartInterval: false,
		nodeExecutablePath: null,
	};

	for (let index = startIndex; index < argv.length; index++) {
		const token = argv[index];
		if (!token) continue;
		if (token === "--help" || token === "-h") {
			parsed.help = true;
		} else if (token === "--base-ref") {
			parsed.baseRef = requireNextValue(argv, index, "--base-ref");
			index += 1;
		} else if (token.startsWith("--base-ref=")) {
			const val = token.slice("--base-ref=".length).trim();
			if (!val) throw new Error("参数 --base-ref 不能为空");
			parsed.baseRef = val;
		} else if (token === "--label") {
			parsed.label = requireNextValue(argv, index, "--label");
			index += 1;
		} else if (token.startsWith("--label=")) {
			const val = token.slice("--label=".length).trim();
			if (!val) throw new Error("参数 --label 不能为空");
			parsed.label = val;
		} else if (token === "--start-interval") {
			parsed.startIntervalSeconds = parseStartInterval(requireNextValue(argv, index, "--start-interval"));
			parsed.explicitStartInterval = true;
			index += 1;
		} else if (token.startsWith("--start-interval=")) {
			parsed.startIntervalSeconds = parseStartInterval(token.slice("--start-interval=".length));
			parsed.explicitStartInterval = true;
		} else if (token === "--node-executable") {
			parsed.nodeExecutablePath = requireNextValue(argv, index, "--node-executable");
			index += 1;
		} else if (token.startsWith("--node-executable=")) {
			const val = token.slice("--node-executable=".length).trim();
			if (!val) throw new Error("参数 --node-executable 不能为空");
			parsed.nodeExecutablePath = val;
		} else {
			throw new Error(`未知或不支持的参数：${token}（如需查看用法请传 --help）`);
		}
	}
	return parsed;
}

async function main(): Promise<void> {
	const args = parseLaunchdCliArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(USAGE_TEXT);
		return;
	}

	const repoRoot = resolve(process.cwd());
	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
	const mainRepositoryRoot = resolveCanonicalMainRepositoryRoot(repoRoot, gitCommonDirectory);
	const userHome = resolve(process.env.HOME?.trim() || homedir());
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory });
	const logsDir = join(repoStateDir, "logs");
	const plistPath = getPlistInstallPath(userHome, args.label);

	if (args.action === "status") {
		const loaded = isLaunchdMainlineTrainAgentLoaded({
			label: args.label,
			expectedMainRepositoryRoot: mainRepositoryRoot,
			expectedBaseRef: args.baseRef,
		});
		process.stdout.write(
			`${JSON.stringify(
				{
					label: args.label,
					baseRef: args.baseRef,
					platform: process.platform,
					plistPath,
					plistExists: existsSync(plistPath),
					loaded,
					mainRepositoryRoot,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	if (args.action === "uninstall") {
		if (process.platform !== "darwin") {
			throw new Error("launchd 卸载仅支持 macOS");
		}
		const uid = process.getuid?.();
		if (uid !== undefined) {
			spawnSync("launchctl", ["bootout", `gui/${uid}/${args.label}`], { stdio: "ignore" });
		}
		if (existsSync(plistPath)) {
			unlinkSync(plistPath);
		}
		process.stdout.write(
			`${JSON.stringify({ uninstalled: true, label: args.label, plistPath, loaded: isLaunchdMainlineTrainAgentLoaded(args.label) }, null, 2)}\n`,
		);
		return;
	}

	// 无论是否显式传 --node-executable，都必须实探目标 Node 对主仓库 better-sqlite3 的原生 ABI 兼容性
	const nodeExecutablePath = args.nodeExecutablePath?.trim()
		? resolve(args.nodeExecutablePath.trim())
		: process.execPath;
	const abiProbe = probeExternalNodeExecutableAbi(nodeExecutablePath, mainRepositoryRoot);
	if (!abiProbe.compatible) {
		process.stderr.write(formatNativeRuntimeAbiFailureMessage("train:launchd", abiProbe));
		process.exit(2);
	}

	const effectiveStartIntervalSeconds = args.explicitStartInterval
		? args.startIntervalSeconds
		: readIdleDispatchPolicyFromRepo(mainRepositoryRoot).launchdStartIntervalSeconds;

	const xml = renderMainlineTrainLaunchdPlistXml({
		label: args.label,
		nodeExecutablePath,
		mainRepositoryRoot,
		gitCommonDirectory,
		baseRef: args.baseRef,
		userHome,
		stdoutLogPath: join(logsDir, "launchd-stdout.log"),
		stderrLogPath: join(logsDir, "launchd-stderr.log"),
		startIntervalSeconds: effectiveStartIntervalSeconds,
		throttleIntervalSeconds: 15,
		nice: 10,
	});

	if (args.action === "render") {
		process.stdout.write(xml);
		return;
	}

	if (process.platform !== "darwin") {
		throw new Error("launchd 安装仅支持 macOS");
	}
	const triggerScriptOnMain = join(mainRepositoryRoot, "scripts", "trigger-mainline-test-train-debounced.ts");
	if (!existsSync(triggerScriptOnMain)) {
		throw new Error(
			`主仓库中尚未存在 ${triggerScriptOnMain}，拒绝注册指向缺失脚本的 launchd 代理；请先将本改动合入主仓库 main 后再执行 install。`,
		);
	}
	const uid = process.getuid?.();
	if (uid === undefined) {
		throw new Error("无法解析当前用户 UID，无法执行 launchctl bootstrap");
	}
	mkdirSync(dirname(plistPath), { recursive: true });
	mkdirSync(logsDir, { recursive: true });
	writeFileSync(plistPath, xml, { encoding: "utf8", mode: 0o644 });

	spawnSync("launchctl", ["bootout", `gui/${uid}/${args.label}`], { stdio: "ignore" });
	const bootstrapResult = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, plistPath], {
		encoding: "utf8",
	});
	if (bootstrapResult.status !== 0) {
		throw new Error(`launchctl bootstrap 失败：${bootstrapResult.stderr || bootstrapResult.stdout}`);
	}

	process.stdout.write(
		`${JSON.stringify(
			{
				installed: true,
				label: args.label,
				plistPath,
				loaded: isLaunchdMainlineTrainAgentLoaded({
					label: args.label,
					expectedMainRepositoryRoot: mainRepositoryRoot,
					expectedBaseRef: args.baseRef,
				}),
				mainRepositoryRoot,
				nodeExecutablePath,
			},
			null,
			2,
		)}\n`,
	);
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void main().catch((error: unknown) => {
		process.stderr.write(`[train:launchd] 失败：${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
