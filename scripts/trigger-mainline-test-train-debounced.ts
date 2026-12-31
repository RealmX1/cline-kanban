import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readMainlineTestTrainPolicyFromRepo } from "../src/mainline-test-train/base-branch-sync-validation-planner";
import { isDedicatedTrain, refreshAfterTrain } from "../src/mainline-test-train/dedicated-train";
import { integrationSummary, readIntegrationResults } from "../src/mainline-test-train/integration-results";
import {
	resolveCanonicalMainRepositoryRoot,
	runDebouncedMainlineTestTrainTrigger,
	wakeTrainAgent,
} from "../src/mainline-test-train/mainline-test-train-debounced-trigger";
import {
	recordNativeProbe,
	writeMainlineTestTrainWarning,
} from "../src/mainline-test-train/mainline-test-train-warning";
import { resolveMainlineTestTrainRepoStateDirectory } from "../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	formatNativeRuntimeAbiFailureMessage,
	probeExternalNodeExecutableAbi,
	probeNativeRuntimeAbiCompatibility,
} from "../src/mainline-test-train/native-runtime-abi-guard";
import {
	resolveGitCommonDirectory,
	validationPlatformKey,
} from "../src/validation-cache/shared-validation-receipt-store";
import { isRvfReviewerSession } from "../test/utilities/host-test-resource-concurrency-gate";
import { isStableController, mainControllerGitDirectory, startTrainCommand } from "./train-controller.mjs";

interface TriggerCliArgs {
	help: boolean;
	wakeAfterTrain?: boolean;
	baseRef: string;
	debounceSeconds: number | undefined;
	maxDebounceSeconds: number | undefined;
	workspaceId: string | null;
	nodeExecutablePath: string | null;
	reason: string;
	detached: boolean;
	dryRun: boolean;
	dispatchRecordedFailureOnly: boolean;
	expectedBaseSha?: string;
	forceRerunFailed: boolean;
	ignoreIdleGate: boolean;
}

const USAGE_TEXT =
	"用法：node --import tsx scripts/trigger-mainline-test-train-debounced.ts --wake-after-train 或 [--base-ref main] [--debounce-seconds 90] [--max-debounce-seconds 300] [--workspace-id <id>] [--node-executable <path>] [--reason <text>] [--detached] [--dry-run] [--dispatch-recorded-failure-only [--expected-base-commit <SHA>]] [--force-rerun-failed] [--ignore-idle-gate]\n";

function requireNextValue(argv: readonly string[], index: number, flagName: string): string {
	const rawNext = argv[index + 1];
	const next = rawNext?.trim() ?? "";
	if (!next || next.startsWith("--")) {
		throw new Error(`参数 ${flagName} 缺少必填值`);
	}
	return next;
}

function requireFullCommitSha(value: string): string {
	if (!/^[a-f0-9]{40}$/u.test(value)) throw new Error("--expected-base-commit 必须是 40 位小写提交 SHA");
	return value;
}

function parseNonNegativeNumberFlag(raw: string, flagName: string): number {
	const trimmed = raw.trim();
	if (trimmed === "") {
		throw new Error(`${flagName} 需要非负数字，收到：${raw}`);
	}
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed < 0) {
		throw new Error(`${flagName} 需要非负数字，收到：${raw}`);
	}
	return parsed;
}

export function parseTriggerCliArgs(argv: readonly string[]): TriggerCliArgs {
	const parsed: TriggerCliArgs = {
		help: false,
		baseRef: "main",
		debounceSeconds: undefined,
		maxDebounceSeconds: undefined,
		workspaceId: null,
		nodeExecutablePath: null,
		reason: "cli-trigger",
		detached: false,
		dryRun: false,
		dispatchRecordedFailureOnly: false,
		forceRerunFailed: false,
		ignoreIdleGate: false,
	};

	for (let index = 0; index < argv.length; index++) {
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
		} else if (token === "--debounce-seconds") {
			parsed.debounceSeconds = parseNonNegativeNumberFlag(
				requireNextValue(argv, index, "--debounce-seconds"),
				"--debounce-seconds",
			);
			index += 1;
		} else if (token.startsWith("--debounce-seconds=")) {
			parsed.debounceSeconds = parseNonNegativeNumberFlag(
				token.slice("--debounce-seconds=".length),
				"--debounce-seconds",
			);
		} else if (token === "--max-debounce-seconds") {
			parsed.maxDebounceSeconds = parseNonNegativeNumberFlag(
				requireNextValue(argv, index, "--max-debounce-seconds"),
				"--max-debounce-seconds",
			);
			index += 1;
		} else if (token.startsWith("--max-debounce-seconds=")) {
			parsed.maxDebounceSeconds = parseNonNegativeNumberFlag(
				token.slice("--max-debounce-seconds=".length),
				"--max-debounce-seconds",
			);
		} else if (token === "--workspace-id") {
			parsed.workspaceId = requireNextValue(argv, index, "--workspace-id");
			index += 1;
		} else if (token.startsWith("--workspace-id=")) {
			const val = token.slice("--workspace-id=".length).trim();
			if (!val) throw new Error("参数 --workspace-id 不能为空");
			parsed.workspaceId = val;
		} else if (token === "--node-executable") {
			parsed.nodeExecutablePath = requireNextValue(argv, index, "--node-executable");
			index += 1;
		} else if (token.startsWith("--node-executable=")) {
			const val = token.slice("--node-executable=".length).trim();
			if (!val) throw new Error("参数 --node-executable 不能为空");
			parsed.nodeExecutablePath = val;
		} else if (token === "--reason") {
			parsed.reason = requireNextValue(argv, index, "--reason");
			index += 1;
		} else if (token.startsWith("--reason=")) {
			const val = token.slice("--reason=".length).trim();
			if (!val) throw new Error("参数 --reason 不能为空");
			parsed.reason = val;
		} else if (token === "--wake-after-train") {
			if (argv.length !== 1) throw new Error("--wake-after-train 必须单独使用");
			parsed.wakeAfterTrain = true;
		} else if (token === "--detached") {
			parsed.detached = true;
		} else if (token === "--dry-run") {
			parsed.dryRun = true;
		} else if (token === "--dispatch-recorded-failure-only") {
			parsed.dispatchRecordedFailureOnly = true;
		} else if (token === "--expected-base-commit") {
			parsed.expectedBaseSha = requireFullCommitSha(requireNextValue(argv, index, "--expected-base-commit"));
			index += 1;
		} else if (token.startsWith("--expected-base-commit=")) {
			parsed.expectedBaseSha = requireFullCommitSha(token.slice("--expected-base-commit=".length).trim());
		} else if (token === "--force-rerun-failed") {
			parsed.forceRerunFailed = true;
		} else if (token === "--ignore-idle-gate") {
			parsed.ignoreIdleGate = true;
		} else {
			throw new Error(`未知或不支持的参数：${token}（如需查看用法请传 --help）`);
		}
	}
	return parsed;
}

export function buildEnvWithPreferredNodeBin(
	nodeExecutablePath: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	worker = false,
): NodeJS.ProcessEnv {
	const binDir = dirname(resolve(nodeExecutablePath));
	const existingPath = baseEnv.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
	const existingEntries = existingPath.split(delimiter).filter(Boolean);
	const nextPath = existingEntries[0] === binDir ? existingPath : [binDir, ...existingEntries].join(delimiter);
	const childEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: nextPath };
	if (worker) childEnv.KANBAN_TRAIN_TRIGGER_WORKER = "1";
	else delete childEnv.KANBAN_TRAIN_TRIGGER_WORKER;
	return childEnv;
}
export function shouldDetachTrainTrigger(
	args: Pick<TriggerCliArgs, "detached" | "dryRun" | "reason">,
	isWorker: boolean,
) {
	return !args.dryRun && !isWorker && (args.detached || args.reason === "launchd-watchpaths");
}

export async function main(): Promise<void> {
	// 只让触发器自身的 re-exec 和 detached 子入口看到防重入标志。收据门禁及后续派修 CLI 都可能直接继承 process.env。
	const isWorker = process.env.KANBAN_TRAIN_TRIGGER_WORKER === "1";
	delete process.env.KANBAN_TRAIN_TRIGGER_WORKER;
	const args = parseTriggerCliArgs(process.argv.slice(2));
	if (args.help) {
		process.stdout.write(USAGE_TEXT);
		return;
	}

	if (isRvfReviewerSession(process.env)) {
		process.stderr.write(
			"[train:trigger] 已拦截：当前处于简化 RVF 审核席（KANBAN_RVF_REVIEWER_SESSION=1），禁止触发集中测试列车。\n",
		);
		process.exit(2);
	}

	const invokedRepoRoot = resolve(process.cwd());
	const gitCommonDirectory = resolveGitCommonDirectory(invokedRepoRoot);
	// 始终归口到规范主仓库根，避免从易失任务工作树触发 --detached 后因工作树清理引发 ENOENT 或环境指纹错位
	const canonicalRepoRoot = resolveCanonicalMainRepositoryRoot(invokedRepoRoot, gitCommonDirectory);

	if (args.nodeExecutablePath) {
		const targetNodePath = resolve(args.nodeExecutablePath);
		const probe = probeExternalNodeExecutableAbi(targetNodePath, canonicalRepoRoot);
		if (!probe.compatible) {
			process.stderr.write(formatNativeRuntimeAbiFailureMessage("train:trigger", probe));
			process.exit(2);
		}
		if (resolve(process.execPath) !== targetNodePath) {
			if (isStableController()) throw new Error("已固定的列车执行器不能切换 Node 环境");
			const stripNodeExeArgs = (rawArgv: readonly string[]): string[] => {
				const out: string[] = [];
				for (let i = 0; i < rawArgv.length; i++) {
					const tok = rawArgv[i];
					if (!tok) continue;
					if (tok === "--node-executable") {
						i += 1;
						continue;
					}
					if (tok.startsWith("--node-executable=")) continue;
					out.push(tok);
				}
				return out;
			};
			const reexec = spawnSync(
				targetNodePath,
				["--import", "tsx", fileURLToPath(import.meta.url), ...stripNodeExeArgs(process.argv.slice(2))],
				{
					cwd: canonicalRepoRoot,
					env: buildEnvWithPreferredNodeBin(targetNodePath, process.env, isWorker),
					stdio: "inherit",
				},
			);
			process.exit(reexec.status ?? 1);
		}
	}

	if (args.wakeAfterTrain) {
		if (!isDedicatedTrain(canonicalRepoRoot, args.baseRef)) return;
		const warning = await refreshAfterTrain(canonicalRepoRoot, args.baseRef);
		if (warning) process.stderr.write(`${warning.message}\n`);
		if (!warning?.blocked && !wakeTrainAgent(canonicalRepoRoot, args.baseRef))
			throw new Error("未能唤醒专机 LaunchAgent，等待巡检。");
		return;
	}

	const abiProbe = probeNativeRuntimeAbiCompatibility();
	const publishObservation =
		!args.dryRun &&
		!args.dispatchRecordedFailureOnly &&
		args.baseRef === "main" &&
		mainControllerGitDirectory(invokedRepoRoot) === gitCommonDirectory;
	const scope = { gitCommonDirectory, baseRef: args.baseRef, platformKey: validationPlatformKey() };
	if (publishObservation) await recordNativeProbe(scope, abiProbe.compatible).catch(() => {});
	if (!abiProbe.compatible) {
		process.stderr.write(formatNativeRuntimeAbiFailureMessage("train:trigger", abiProbe));
		process.exit(2);
	}

	const policyDefaults = readMainlineTestTrainPolicyFromRepo(canonicalRepoRoot);
	const effectiveDebounceSeconds = args.debounceSeconds ?? policyDefaults?.trainDebounceSeconds;
	const effectiveMaxDebounceSeconds = args.maxDebounceSeconds ?? policyDefaults?.trainMaxDebounceSeconds;

	// launchd 同一标签不会重入，将长任务交给独立进程组，下一轮巡检仍可监督并接纳新目标。
	if (shouldDetachTrainTrigger(args, isWorker)) {
		const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory });
		const logsDir = join(repoStateDir, "logs");
		mkdirSync(logsDir, { recursive: true });
		const logPath = join(logsDir, "trigger.log");
		const logFd = openSync(logPath, "a");
		const canonicalScriptPath = join(canonicalRepoRoot, "scripts", "trigger-mainline-test-train-debounced.ts");
		const stable = isStableController();
		const detachedScriptPath = stable
			? process.argv[1]
			: existsSync(canonicalScriptPath)
				? canonicalScriptPath
				: fileURLToPath(import.meta.url);
		const forwardedArgs = process.argv.slice(2).filter((token) => token !== "--detached");
		const loader = stable ? [] : ["--import", "tsx"];
		const child = spawn(process.execPath, [...loader, detachedScriptPath, ...forwardedArgs], {
			cwd: canonicalRepoRoot,
			env: buildEnvWithPreferredNodeBin(process.execPath, process.env, true),
			detached: true,
			stdio: ["ignore", logFd, logFd],
		});
		child.unref();
		process.stdout.write(
			`${JSON.stringify(
				{
					detached: true,
					pid: child.pid ?? null,
					canonicalRepoRoot,
					scriptPath: detachedScriptPath,
					baseRef: args.baseRef,
					reason: args.reason,
					logPath,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	const result = await runDebouncedMainlineTestTrainTrigger({
		repositoryPath: canonicalRepoRoot,
		baseRef: args.baseRef,
		debounceSeconds: effectiveDebounceSeconds,
		maxDebounceSeconds: effectiveMaxDebounceSeconds,
		workspaceId: args.workspaceId,
		reason: args.reason,
		dryRun: args.dryRun,
		dispatchRecordedFailureOnly: args.dispatchRecordedFailureOnly,
		expectedBaseSha: args.expectedBaseSha,
		forceRerunFailed: args.forceRerunFailed,
		ignoreIdleGate: args.ignoreIdleGate,
		env: buildEnvWithPreferredNodeBin(process.execPath),
	});
	if (result.refreshWarning) process.stderr.write(`${result.refreshWarning}\n`);
	if (result.requestImmediateFollowup && !wakeTrainAgent(canonicalRepoRoot, args.baseRef)) {
		process.stderr.write("未能唤醒专机 LaunchAgent，等待巡检。\n");
	}
	if (result.outcome === "base_ref_unresolvable" && !args.dryRun && !args.dispatchRecordedFailureOnly)
		await writeMainlineTestTrainWarning({ ...scope, pending: true, reason: "stalled" }).catch(() => {});
	const integrationTests = result.lastRunId
		? integrationSummary(
				await readIntegrationResults(
					resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory }),
					result.lastRunId,
				),
			)
		: null;
	process.stdout.write(`${JSON.stringify({ ...result, integrationTests }, null, 2)}\n`);
	if (
		result.outcome === "interrupted" ||
		result.outcome === "completed_failed" ||
		result.outcome === "already_running_wait_exhausted" ||
		result.outcome === "environment_blocked" ||
		result.outcome === "base_ref_unresolvable"
	) {
		process.exit(1);
	}
}

const currentFilePath = fileURLToPath(import.meta.url);
export const start = () => startTrainCommand(main, "train:trigger");
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void start();
}
