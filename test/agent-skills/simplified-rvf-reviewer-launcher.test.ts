import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION } from "../../src/core/kanban-cli-invocation-environment-actor-claims";
import { KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START } from "../../src/terminal/kanban-task-agent-session-work-unit-identity-environment";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { nodeScriptHeader } from "../utilities/node-script-header";

const launcherScriptPath = fileURLToPath(
	new URL(
		"../../.codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs",
		import.meta.url,
	),
);

// 审核者必须保留的运行时定位变量：3b762 清掉它之后，两席都把 CLI 找不到误报成缺陷。
const KEPT_RUNTIME_CLI_PATH_VARIABLE = "KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH";
const IDENTITY_VARIABLES_REVIEWERS_MUST_NOT_INHERIT = [
	...new Set([
		...KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START,
		...KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION,
		"CLAUDECODE",
	]),
].filter((name) => name !== KEPT_RUNTIME_CLI_PATH_VARIABLE);

// 三家 harness 的替身：按可执行文件名扮演 codex / agy / claude，按控制目录里的场景文件输出对应的事件流，
// 并把收到的参数与相关环境变量记下来，供测试断言启动参数和环境清理。
const DEFAULT_FAKE_AGY_MODELS_STDOUT =
	[
		"Fetching available models...",
		"gemini-4-neon-high\tGemini 4 Neon (High)",
		"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
		"gemini-4-neon-medium\tGemini 4 Neon (Medium)",
		"gemini-4-neon-low\tGemini 4 Neon (Low)",
		"gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
		"gemini-4-carbon-high\tGemini 4 Carbon (High)",
		"gemini-4-carbon-low\tGemini 4 Carbon (Low)",
		"gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
		"gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
		"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
		"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
	].join("\\n") + "\\n";

const FAKE_HARNESS_SOURCE = `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const name = basename(process.argv[1]);
const args = process.argv.slice(2);
const controlDirectory = process.env.RVF_STUB_CONTROL_DIRECTORY;
if (name === "agy" && args[0] === "models") {
	appendFileSync(join(controlDirectory, "agy.models.calls.jsonl"), JSON.stringify({ args }) + "\\n");
	const modelsScenarioPath = join(controlDirectory, "agy.models.scenario");
	const modelsScenario = existsSync(modelsScenarioPath) ? readFileSync(modelsScenarioPath, "utf8").trim() : "default";
	if (modelsScenario === "fail") {
		process.stderr.write("offline: failed to fetch models\\n");
		process.exit(1);
	}
	if (modelsScenario === "empty") {
		process.stdout.write("Fetching available models...\\n");
		process.exit(0);
	}
	const customStdoutPath = join(controlDirectory, "agy.models.stdout");
	if (modelsScenario === "custom" && existsSync(customStdoutPath)) {
		process.stdout.write(readFileSync(customStdoutPath, "utf8"));
		process.exit(0);
	}
	process.stdout.write("${DEFAULT_FAKE_AGY_MODELS_STDOUT}");
	process.exit(0);
}
const scenarioPath = join(controlDirectory, name + ".scenario");
const scenario = existsSync(scenarioPath) ? readFileSync(scenarioPath, "utf8").trim() : "ok";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(KANBAN|CLINE_KANBAN|CLAUDE|CODEX|CURSOR|ANTIGRAVITY)/.test(key)));
appendFileSync(join(controlDirectory, name + ".calls.jsonl"), JSON.stringify({ args, cwd: process.cwd(), env }) + "\\n");
const valueAfter = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const supplement = scenario === "multi" ? "PERF a:1 重复读盘\\nWATCH b:2 峰值内存随版本增长\\nVALUE c:3 可去掉一层状态" : scenario === "auxiliary" ? "- **FULL**：共享筛选覆盖不足" : ["advice", "late", "drift"].includes(scenario) ? "FULL source.txt:1 共享筛选漏选，局部和列车均无法覆盖" : scenario === "none" ? "NONE" : null;
if (scenario === "timeout") await new Promise((resolve) => setTimeout(resolve, 30_000));
if (scenario === "late") {
	const round = process.env.RVF_STUB_ROUND;
	const run = (...args) => execFileSync(process.execPath, [process.env.RVF_STUB_LAUNCHER, ...args, "--round-dir", round], { encoding: "utf8" });
	writeFileSync(join(controlDirectory, "cutoff.json"), run("supplement-summary", "--close", "--json"));
	try {
		run("supplement", "--exclude-model", "gpt-6.3-astra");
	} catch (err) {
		writeFileSync(join(controlDirectory, "duplicate.txt"), err.stderr);
	}
}
if (name === "codex") {
	const threadId = scenario === "mismatch" ? "unexpected" : args[1] === "resume" ? args.at(-2) : "codex-thread-1";
	const requestedModel = valueAfter("-m") ?? "gpt-6.3-astra";
	const effortConfig = args.find((entry, index) => index > 0 && args[index - 1] === "-c" && entry.startsWith("model_reasoning_effort="));
	const requestedEffort = effortConfig?.match(/model_reasoning_effort="([^"]+)"/)?.[1] ?? "ultra";
	out({ type: "thread.started", thread_id: threadId });
	const now = new Date();
	const pad = (value) => String(value).padStart(2, "0");
	const directory = join(process.env.CODEX_HOME, "sessions", String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "rollout-2026-12-01T00-00-00-" + threadId + ".jsonl"), JSON.stringify({ type: "turn_context", payload: { model: requestedModel, effort: requestedEffort } }) + "\\n");
	if (scenario === "transient-error") out({ type: "error", message: "Reconnecting... 1/5 (rate limit)" });
	const message = supplement ?? (scenario === "short-401" ? "未发现问题。已核对 401 Unauthorized 与 quota 处理。" : "事件流里的最后一条消息");
	if (scenario === "auth-failed") {
		out({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } });
		writeFileSync(valueAfter("-o"), "");
		process.exit(1);
	}
	if (scenario !== "empty") out({ type: "item.completed", item: { type: "agent_message", text: message } });
	if (scenario !== "no-turn-completed") out({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } });
	writeFileSync(valueAfter("-o"), scenario === "empty" || scenario === "no-turn-completed" ? "" : scenario === "ok" ? "Codex 完整报告" : message);
} else if (name === "agy") {
	const conversationId = valueAfter("--conversation") ?? "agy-conversation-1";
	const resumed = args.includes("--conversation");
	out({ event: "init", conversation_id: conversationId, init: { model: scenario === "drift" ? "gemini-4-helium-high" : valueAfter("--model") } });
	if (scenario === "denied-partial" || scenario === "denied-quota") {
		const commandLine = scenario === "denied-quota" ? "sed -n 1,5p quota-notes.md" : "sed -n 1,5p source.txt";
		out({ event: "step_update", step_update: { conversation_id: conversationId, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: commandLine }, error: { type: "TOOL_ERROR", message: "permission check failed: user denied permission to run command" } } } });
	}
	const response = scenario === "empty-fence" ? "\\x60\\x60\\x60text\\n  \\n\\x60\\x60\\x60" : scenario === "third" ? "NONE。" : supplement ?? (scenario === "ok" ? "Antigravity 报告" : scenario === "denied-partial" ? "我先看一下 diff。" : "");
	const denied = scenario === "denied" || scenario === "denied-partial" || scenario === "denied-quota" ? { denied_actions: [{ action: "command", display_name: "Bash" }] } : {};
	const status = scenario === "object-error" ? { status: "ERROR", error: { code: 5, message: "boom" } } : { status: "SUCCESS" };
	const usage = scenario === "third" ? {input_tokens:5100,cache_read_tokens:4070,output_tokens:310} : scenario === "multi" ? {input_tokens:100,cache_read_tokens:2} : resumed ? { input_tokens: 5000, cache_read_tokens: 4000, output_tokens: 300 } : { input_tokens: 2000, cache_read_tokens: 1500, output_tokens: 70 };
	out({ event: "result", result: { conversation_id: conversationId, response, usage, ...status, ...denied } });
} else if (name === "claude") {
	const sessionId = valueAfter("--session-id") ?? valueAfter("--resume");
	if (scenario === "edit") writeFileSync(join(process.cwd(), "reviewer-edit.txt"), "审核者不该写入工作树");
	if (scenario === "stage-only") {
		const original = readFileSync("source.txt", "utf8");
		writeFileSync("source.txt", "审核者暂存的另一个版本\\n");
		execFileSync("git", ["add", "source.txt"]);
		writeFileSync("source.txt", original);
	}
	const quota = scenario === "quota";
	const requestedModel = valueAfter("--model") ?? "claude-opus-5-5";
	out({
		type: "result",
		subtype: "success",
		is_error: quota,
		result: supplement ?? (quota ? "You've hit your weekly limit · resets 8pm (America/Los_Angeles)" : "Claude 报告"),
		session_id: sessionId,
		total_cost_usd: quota ? 0 : args.includes("--resume") ? 1.5 : 1.25,
		usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900, output_tokens: 40 },
		modelUsage: quota ? {} : {
			[requestedModel]: {costUSD: 1.25, outputTokens: scenario === "unknown-baseline" ? undefined : args.includes("--resume") ? 80 : 40},
			...(scenario === "auxiliary" ? { "claude-haiku-4-5": {costUSD: 0.01, outputTokens: 5} } : {})
		},
	});
	if (quota) process.exitCode = 1;
}
`;

interface RecordedHarnessCall {
	args: string[];
	cwd: string;
	env: Record<string, string>;
}

interface SeatMeta {
	seat: string;
	seatName: string;
	requestedProfile?: string;
	requestedModel: string;
	requestedEffort: string;
	status: string;
	statusReason: string | null;
	nativeSessionId: string | null;
	observedModels: string[] | null;
	removedEnvironmentKeys: string[];
	worktreeChangedDuringRun: boolean;
	invocations: {
		kind: string;
		status: string;
		statusReason: string | null;
		finishedAt: string | null;
		pid: number | null;
		worktreeFingerprintAfter: string | null;
		usage: unknown;
		costUsd: number | null;
	}[];
}

interface RoundSummary {
	dispatched: number;
	delivered: number;
	degraded: boolean;
	seats: {
		seatName: string;
		status: string;
		launches: number;
		resumes: number;
		costUsd: number | null;
		durationMs: number | null;
		usage: {
			inputTokens: number | null;
			cachedInputTokens: number | null;
			outputTokens: number | null;
			lowerBound: boolean;
		} | null;
	}[];
}

interface LauncherHarness {
	repository: IsolatedGitTestRepository;
	worktreePath: string;
	roundDirectoryPath: string;
	promptFilePath: string;
	codexHomePath: string;
	controlDirectoryPath: string;
	preferencesPath: string;
	modelDiscoveryCachePath: string;
	runLauncher(
		args: string[],
		extraEnv?: Record<string, string>,
	): { status: number | null; stdout: string; stderr: string };
	setScenario(harnessName: string, scenario: string): void;
	readCalls(harnessName: string): RecordedHarnessCall[];
	readMeta(seatName: string): SeatMeta;
	writeMeta(seatName: string, meta: SeatMeta): void;
}

function createLauncherHarness(fixture: IsolatedGitTestWorkspaceFixture): LauncherHarness {
	const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "reviewed-worktree" });
	writeFileSync(join(repository.repositoryPath, "source.txt"), "已提交内容\n");
	repository.commitAllRepositoryFilesAtDate({ message: "base", authorAndCommitterIsoDate: "2026-12-01T00:00:00Z" });

	const binDirectoryPath = join(fixture.fixtureRootDirectoryPath, "fake-harness-bin");
	const controlDirectoryPath = join(fixture.fixtureRootDirectoryPath, "fake-harness-control");
	const codexHomePath = join(fixture.fixtureRootDirectoryPath, "codex-home");
	const roundDirectoryPath = join(fixture.fixtureRootDirectoryPath, "round");
	for (const directoryPath of [binDirectoryPath, controlDirectoryPath, codexHomePath, roundDirectoryPath]) {
		mkdirSync(directoryPath, { recursive: true });
	}
	for (const harnessName of ["codex", "agy", "claude"]) {
		const executablePath = join(binDirectoryPath, harnessName);
		writeFileSync(executablePath, `${nodeScriptHeader()}\n${FAKE_HARNESS_SOURCE}`);
		chmodSync(executablePath, 0o755);
	}
	const antigravitySettingsDirectoryPath = join(fixture.isolatedHomeDirectoryPath, ".gemini", "antigravity-cli");
	mkdirSync(antigravitySettingsDirectoryPath, { recursive: true });
	writeFileSync(
		join(antigravitySettingsDirectoryPath, "settings.json"),
		JSON.stringify({ model: "x", trustedWorkspaces: ["/already/trusted"] }),
	);
	const promptFilePath = join(roundDirectoryPath, "prompt.md");
	writeFileSync(promptFilePath, "请独立审核一项工作。\n");

	const inheritedIdentity = Object.fromEntries(
		IDENTITY_VARIABLES_REVIEWERS_MUST_NOT_INHERIT.map((name) => [name, `parent-${name}`]),
	);
	const preferencesPath = join(fixture.fixtureRootDirectoryPath, "unused-rvf-preferences.json");
	const modelDiscoveryCachePath = join(fixture.fixtureRootDirectoryPath, "isolated-rvf-model-cache.json");
	const environment = fixture.createIsolatedChildProcessEnvironment({
		...inheritedIdentity,
		PATH: `${binDirectoryPath}${delimiter}${process.env.PATH ?? ""}`,
		RVF_STUB_CONTROL_DIRECTORY: controlDirectoryPath,
		RVF_STUB_LAUNCHER: launcherScriptPath,
		RVF_STUB_ROUND: roundDirectoryPath,
		CODEX_HOME: codexHomePath,
		KANBAN_RVF_REVIEWER_PREFERENCES_PATH: preferencesPath,
		KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-cache.json"),
		KANBAN_RVF_MODEL_DISCOVERY_CACHE_PATH: modelDiscoveryCachePath,
		[KEPT_RUNTIME_CLI_PATH_VARIABLE]: "/opt/kanban/bound-cli",
		CLAUDE_CODE_OAUTH_TOKEN: "login-token-kept",
		KANBAN_ALLOW_FULL_TEST_SUITE: "1",
	});

	return {
		repository,
		worktreePath: repository.repositoryPath,
		roundDirectoryPath,
		promptFilePath,
		codexHomePath,
		controlDirectoryPath,
		preferencesPath,
		modelDiscoveryCachePath,
		runLauncher(args, extraEnv = {}) {
			const completed = spawnSync(process.execPath, [launcherScriptPath, ...args], {
				env: { ...environment, ...extraEnv },
				encoding: "utf8",
			});
			return { status: completed.status, stdout: completed.stdout, stderr: completed.stderr };
		},
		setScenario(harnessName, scenario) {
			writeFileSync(join(controlDirectoryPath, `${harnessName}.scenario`), scenario);
		},
		readCalls(harnessName) {
			return readFileSync(join(controlDirectoryPath, `${harnessName}.calls.jsonl`), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as RecordedHarnessCall);
		},
		readMeta(seatName) {
			return JSON.parse(readFileSync(join(roundDirectoryPath, "seats", seatName, "meta.json"), "utf8")) as SeatMeta;
		},
		writeMeta(seatName, meta) {
			writeFileSync(join(roundDirectoryPath, "seats", seatName, "meta.json"), JSON.stringify(meta));
		},
	};
}

function launchSeat(harness: LauncherHarness, seat: string, extraArgs: string[] = []) {
	return harness.runLauncher([
		"launch",
		"--seat",
		seat,
		"--worktree",
		harness.worktreePath,
		"--round-dir",
		harness.roundDirectoryPath,
		"--prompt-file",
		harness.promptFilePath,
		...(seat === "claude" && !extraArgs.includes("--claude-permission-mode")
			? ["--claude-permission-mode", "bypassPermissions"]
			: []),
		...extraArgs,
	]);
}

function readSummary(harness: LauncherHarness, extraArgs: string[] = []): { json: RoundSummary; markdown: string } {
	const json = JSON.parse(
		harness.runLauncher(["summary", "--round-dir", harness.roundDirectoryPath, "--json", ...extraArgs]).stdout,
	) as RoundSummary;
	const markdown = harness.runLauncher(["summary", "--round-dir", harness.roundDirectoryPath, ...extraArgs]).stdout;
	return { json, markdown };
}

function snapshot(harness: LauncherHarness, worktreePath: string, label: string, from: string) {
	return harness.runLauncher([
		"snapshot",
		"--worktree",
		worktreePath,
		"--round-dir",
		harness.roundDirectoryPath,
		"--label",
		label,
		"--from",
		from,
	]);
}

function setupReview() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(() => fixture.cleanup());
	const harness = createLauncherHarness(fixture);
	writeFileSync(join(harness.worktreePath, "source.txt"), "原快照\n");
	const review = snapshot(harness, harness.worktreePath, "review", "HEAD");
	expect(review.status).toBe(0);
	const { snapshotCommit } = JSON.parse(review.stdout) as { snapshotCommit: string };
	const round = harness.roundDirectoryPath;
	return {
		harness,
		round,
		snapshotCommit,
		ask: (...extra: string[]) =>
			harness.runLauncher(["supplement", "--round-dir", round, "--exclude-model", "gemini-4-carbon-high", ...extra]),
		summary: (...extra: string[]) => {
			const result = harness.runLauncher(["supplement-summary", "--round-dir", round, "--json", ...extra]);
			expect(result.stderr).toBe("");
			return JSON.parse(result.stdout) as {
				seats: { seatName: string; status: string; late: boolean }[];
				closedAt: number | null;
			};
		},
	};
}

describe("简化 RVF 远程委派", () => {
	it("默认 Codex 席先核对显式模型委派，已取消才允许原生补位", () => {
		const { harness, round } = setupReview();
		const seat = join(round, "seats", "codex");
		mkdirSync(seat, { recursive: true });
		writeFileSync(
			join(seat, "meta.json"),
			JSON.stringify({
				seat: "codex",
				seatName: "codex",
				worktree: harness.worktreePath,
				requestedModel: "gpt-6.3-astra",
				status: "interrupted",
				delegation: { id: "original" },
				invocations: [{ kind: "launch", status: "interrupted" }],
			}),
		);
		const command = join(harness.controlDirectoryPath, "kanban");
		writeFileSync(
			command,
			`${nodeScriptHeader()}
console.log(JSON.stringify({version:1, id:"original", agent:"codex",status:"cancelled",executionUnconfirmed:process.env.TEST_UNCONFIRMED==="yes"}));
`,
		);
		chmodSync(command, 0o755);
		const replace = (unconfirmed: string) =>
			harness.runLauncher(
				[
					"launch",
					"--seat",
					"codex",
					"--seat-name",
					"codex-2",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					round,
					"--prompt-file",
					harness.promptFilePath,
				],
				{ [KEPT_RUNTIME_CLI_PATH_VARIABLE]: command, TEST_UNCONFIRMED: unconfirmed },
			);
		expect(replace("yes").status).toBe(2);
		expect(replace("no").status).toBe(0);
		expect(harness.readCalls("codex")).toHaveLength(1);
	}, 60_000);

	it("换名及切换原生均回查原委派，未确认时禁补，迟报只收一次", () => {
		const { harness, round } = setupReview();
		const seat = join(round, "seats", "agy");
		mkdirSync(seat, { recursive: true });
		const command = join(harness.controlDirectoryPath, "kanban");
		writeFileSync(
			command,
			`${nodeScriptHeader()}
if (process.argv[3] !== "get" || process.env.KANBAN_CLI_HARD_TIMEOUT_MS || process.env.KANBAN_CLI_TRPC_TIMEOUT_MS) process.exit(1);
const mode=process.env.TEST_DELEGATION_STATUS;
if (mode === "lost") process.exit(1);
console.log(JSON.stringify({ version:1, id:mode==="wrong"?"wrong":"original", agent:"agy",
	status: mode==="running"||mode==="completed"?mode:"failed",
	nativeId:mode==="resume"||mode==="completed"?"session":undefined, failure:mode==="orphan"?"interrupted":"execution",
	error:mode==="completed"?undefined:"原失败", report:mode==="completed"?"迟报":undefined }));
`,
		);
		chmodSync(command, 0o755);
		writeFileSync(
			join(seat, "meta.json"),
			JSON.stringify({
				seat: "agy",
				seatName: "agy",
				worktree: harness.worktreePath,
				requestedModel: "gemini-4-neon-xhigh",
				status: "interrupted",
				delegation: { id: "original" },
				invocations: [{ kind: "launch", status: "interrupted", statusReason: "超时" }],
			}),
		);
		const replace = (mode: string, delegated = false) =>
			harness.runLauncher(
				[
					"launch",
					"--seat",
					"agy",
					"--seat-name",
					"agy-2",
					"--model",
					"gemini-4-neon-xhigh",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					round,
					"--prompt-file",
					harness.promptFilePath,
					...(delegated ? ["--delegate"] : []),
				],
				{
					[KEPT_RUNTIME_CLI_PATH_VARIABLE]: command,
					TEST_DELEGATION_STATUS: mode,
					KANBAN_CLI_HARD_TIMEOUT_MS: "240000",
					KANBAN_CLI_TRPC_TIMEOUT_MS: "215000",
				},
			);
		for (const mode of ["lost", "wrong", "running", "orphan"])
			expect(replace(mode, mode === "running").status).toBe(2);
		expect(replace("resume").stderr).toContain("请先 resume");
		expect(harness.readMeta("agy").invocations[0]).toMatchObject({ statusReason: "超时" });
		expect(replace("completed").status).toBe(0);
		expect(readFileSync(join(seat, "report.md"), "utf8")).toBe("迟报");
		expect(replace("completed").status).toBe(2);
		expect(existsSync(join(round, "seats", "agy-2"))).toBe(false);
		expect(existsSync(join(harness.controlDirectoryPath, "agy.calls.jsonl"))).toBe(false);
	}, 60_000);

	it("续接启动器退出后对账原回合，持久记录运行状态并收回已完成首报", () => {
		const { harness, round } = setupReview();
		const seat = join(round, "seats", "claude");
		mkdirSync(seat, { recursive: true });
		const command = join(harness.controlDirectoryPath, "kanban");
		writeFileSync(
			command,
			`${nodeScriptHeader()}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv[3] !== "get") {
	fs.writeFileSync(path.join(__dirname, "unexpected-resume"), "duplicate");
	process.exit(1);
}
const status = process.env.TEST_DELEGATION_STATUS;
if (status === "unknown") process.exit(1);
console.log(JSON.stringify({ version:1, id:"original", agent:"claude", nativeId:"session", status,
	report: status === "completed" ? "冻结首报" : undefined }));
`,
		);
		chmodSync(command, 0o755);
		writeFileSync(
			join(seat, "meta.json"),
			JSON.stringify({
				seat: "claude",
				seatName: "claude",
				status: "running",
				worktree: harness.worktreePath,
				nativeSessionId: "session",
				delegation: { id: "original" },
				invocations: [
					{ index: 1, kind: "launch", status: "interrupted" },
					{ index: 2, kind: "resume", status: "running" },
				],
			}),
		);
		const resume = (status: string) =>
			harness.runLauncher(["resume", "--seat-dir", seat], {
				[KEPT_RUNTIME_CLI_PATH_VARIABLE]: command,
				TEST_DELEGATION_STATUS: status,
			});
		expect(resume("unknown").status).toBe(2);
		expect(harness.readMeta("claude")).toMatchObject({
			status: "interrupted",
			delegation: { observedStatus: "unknown" },
		});
		expect(resume("running").status).toBe(2);
		expect(harness.readMeta("claude")).toMatchObject({
			status: "running",
			delegation: { observedStatus: "running" },
		});
		expect(resume("completed").status).toBe(0);
		expect(harness.readMeta("claude")).toMatchObject({
			status: "delivered",
			delegation: { observedStatus: "completed" },
		});
		expect(readFileSync(join(seat, "report.md"), "utf8")).toBe("冻结首报");
		expect(resume("completed").stderr).toContain("禁止覆盖");
		expect(existsSync(join(harness.controlDirectoryPath, "unexpected-resume"))).toBe(false);
	}, 60_000);

	it("跳过本机禁用状态，对首审和修复复审分别提供冻结快照与对应补丁", () => {
		const { harness, round, snapshotCommit } = setupReview();
		const command = join(harness.controlDirectoryPath, "kanban");
		writeFileSync(
			command,
			`${nodeScriptHeader()}
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const request = JSON.parse(fs.readFileSync(process.argv.at(-1), "utf8"));
const id = crypto.createHash("sha256").update(request.key).digest("hex");
const source = fs.readFileSync(path.join(request.cwd, "source.txt"), "utf8");
const patch = fs.readFileSync(request.materials[0], "utf8");
if (fs.existsSync(path.join(request.cwd, ".git")) || request.executionInstance !== "ws-a") process.exit(1);
console.log(JSON.stringify({version:1, agent:"claude", executionInstance:"ws-a", id, nativeId:"reviewer", status:"completed", report:source+patch}));
`,
		);
		chmodSync(command, 0o755);
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "本机不登录" } }));
		const launch = (directory: string) => {
			const result = harness.runLauncher(
				[
					"launch",
					"--seat",
					"claude",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					directory,
					"--prompt-file",
					harness.promptFilePath,
					"--execution-instance",
					"ws-a",
					"--claude-permission-mode",
					"dontAsk",
				],
				{ [KEPT_RUNTIME_CLI_PATH_VARIABLE]: command },
			);
			expect(result.status, result.stderr + result.stdout).toBe(0);
			return readFileSync(join(directory, "seats", "claude", "report.md"), "utf8");
		};
		writeFileSync(join(harness.worktreePath, "source.txt"), "修复版\n");
		expect(snapshot(harness, harness.worktreePath, "fix", snapshotCommit).status).toBe(0);
		writeFileSync(join(harness.worktreePath, "source.txt"), "后来改动\n");
		expect(launch(round)).toBe("原快照\n" + readFileSync(join(round, "material", "review.patch"), "utf8"));
		expect(launch(join(round, "fix-review"))).toBe(
			"修复版\n" + readFileSync(join(round, "material", "fix.patch"), "utf8"),
		);
	}, 60_000);
});

describe("简化 RVF 首报后独立追加", () => {
	it("三种宿主各续接一次，冻结首报与首审统计，保留独立用量和异构来源", () => {
		const { harness, round, ask, summary, snapshotCommit } = setupReview();
		const seats = ["codex", "agy", "claude"];
		expect(summary()).toMatchObject({ status: "absent" });
		for (const seat of seats) {
			expect(launchSeat(harness, seat).status).toBe(0);
			const prompt = harness.readCalls(seat)[0]?.args.at(-1);
			expect(prompt).toContain("请独立审核一项工作。");
			expect(prompt).not.toMatch(/FULL|WATCH|NONE|首报|合回后列车/);
			harness.setScenario(seat, seat === "claude" ? "none" : "advice");
		}
		const readOriginals = () =>
			seats.flatMap((seat) =>
				["meta.json", "report.md", "prompt.md", "invocation-1.stdout"].map((file) =>
					readFileSync(join(round, "seats", seat, file), "utf8"),
				),
			);
		const originals = readOriginals();
		const before = readSummary(harness);
		expect(harness.runLauncher(["resume", "--seat-dir", join(round, "seats", "codex")]).stderr).toContain("禁止覆盖");
		const asked = ask();
		expect(asked.stderr).toBe("");
		expect(asked.status).toBe(0);
		expect(ask("--topics", "validation").status).toBe(2);
		expect(readOriginals()).toEqual(originals);
		expect(readSummary(harness)).toEqual(before);
		for (const seat of seats) {
			const calls = harness.readCalls(seat);
			expect(calls).toHaveLength(2);
			expect(calls[1]?.args).toContain(harness.readMeta(seat).nativeSessionId);
			expect(calls[1]?.env.KANBAN_RVF_REVIEWER_SESSION).toBe("1");
			expect(calls[1]?.args.at(-1)).toContain("VALUE");
			expect(calls[1]?.args.at(-1)).not.toMatch(/完整报告|source.txt|主 Agent|运行环境说明/);
			expect(existsSync(join(round, "follow-up", seat, "invocation-1.stdout.gz"))).toBe(true);
		}
		expect(harness.readCalls("codex")[1]?.args).toContain('sandbox_mode="read-only"');
		expect(harness.readCalls("claude")[1]?.args).not.toContain("--tools");
		expect(harness.readCalls("claude")[1]?.args).toContain("dontAsk");
		expect(JSON.parse(readFileSync(join(round, "follow-up", "agy", "agy-settings.json"), "utf8"))).toMatchObject({
			permissions: { allow: [] },
		});
		expect(summary("--close")).toMatchObject({
			snapshotCommit,
			adviceSessions: 2,
			adviceFamilies: 2,
			fixStatus: "unknown",
			seats: [
				{
					seatName: "agy",
					status: "advice",
					late: false,
					usage: { inputTokens: 5500, cachedInputTokens: 2500, outputTokens: 230 },
				},
				{ seatName: "claude", status: "none", costUsd: 0.25 },
				{ seatName: "codex", status: "advice", family: "codex:astra", usage: { inputTokens: 1000 } },
			],
		});
		writeFileSync(join(harness.worktreePath, "source.txt"), "修复后的候选\n");
		expect(snapshot(harness, harness.worktreePath, "fix", snapshotCommit).status).toBe(0);
		expect(summary()).toMatchObject({ snapshotCommit, fixStatus: "changed" });
	}, 60_000);

	it("完整专题保留可行动的各条增量，累计量回退与缺失不补零", () => {
		const { harness, ask, summary } = setupReview();
		expect(launchSeat(harness, "agy").status).toBe(0);
		harness.setScenario("agy", "multi");
		expect(ask().status).toBe(0);
		expect(summary()).toMatchObject({
			seats: [
				{
					status: "advice",
					items: [{ tag: "PERF" }, { tag: "WATCH" }, { tag: "VALUE" }],
					usage: { inputTokens: null, cachedInputTokens: null, outputTokens: null },
				},
			],
		});
	}, 60_000);

	it("后台启动前已经截止，不能再派发", () => {
		const { harness, ask, summary } = setupReview();
		expect(launchSeat(harness, "agy").status).toBe(0);
		const closed = summary("--close");
		expect(closed).toMatchObject({ status: "absent", closedAt: expect.any(Number) });
		expect(summary("--close")).toEqual(closed);
		expect(ask().status).toBe(2);
		expect(harness.readCalls("agy")).toHaveLength(1);
	}, 60_000);

	it("运行中可关闭采纳窗口，重复调用不二次派发，迟到意见独立留存", () => {
		const { harness, round, ask, summary } = setupReview();
		expect(launchSeat(harness, "agy").status).toBe(0);
		harness.setScenario("agy", "late");
		expect(ask("--topics", "validation").status).toBe(0);
		expect(harness.readCalls("agy")).toHaveLength(2);
		expect(harness.readCalls("agy")[1]?.args.at(-1)).not.toMatch(/PERF|WATCH|VALUE/);
		const cutoff = JSON.parse(readFileSync(join(harness.controlDirectoryPath, "cutoff.json"), "utf8")) as {
			closedAt: number;
		};
		expect(cutoff).toMatchObject({ seats: [{ status: "running" }] });
		expect(readFileSync(join(harness.controlDirectoryPath, "duplicate.txt"), "utf8")).toContain("不重复调用");
		expect(summary("--close")).toMatchObject({
			closedAt: cutoff.closedAt,
			adviceSessions: 0,
			adviceFamilies: 0,
			seats: [{ status: "advice", late: true }],
		});
		expect(readFileSync(join(round, "follow-up", "agy", "reply.md"), "utf8")).toContain("FULL");
	}, 60_000);

	it("拒权、异会话、额度耗尽不污染首审或不可用缓存", () => {
		const { harness, ask, summary } = setupReview();
		for (const seat of ["agy", "claude", "codex"]) expect(launchSeat(harness, seat).status).toBe(0);
		harness.setScenario("agy", "denied-partial");
		harness.setScenario("claude", "quota");
		harness.setScenario("codex", "mismatch");
		const before = readSummary(harness);
		expect(ask().status).toBe(0);
		expect(summary()).toMatchObject({
			adviceSessions: 0,
			seats: [
				{ status: "interrupted" },
				{ status: "unavailable", observedModels: null },
				{ status: "identity_mismatch" },
			],
		});
		expect(readSummary(harness)).toEqual(before);
		expect(launchSeat(harness, "claude", ["--seat-name", "claude-new"]).status).toBe(1);
		expect(harness.readCalls("claude")).toHaveLength(3);
	}, 60_000);

	it("按原生会话去重，同一家族两席只算一家，缺 ID、同族自审、未解析均不投票", () => {
		const { harness, ask, summary } = setupReview();
		for (const name of ["agy", "agy-b", "agy-copy", "agy-missing"])
			expect(launchSeat(harness, "agy", ["--seat-name", name]).status).toBe(0);
		harness.writeMeta("agy-b", { ...harness.readMeta("agy-b"), nativeSessionId: "agy-session-2" });
		harness.writeMeta("agy-missing", { ...harness.readMeta("agy-missing"), nativeSessionId: null });
		expect(launchSeat(harness, "claude").status).toBe(0);
		expect(launchSeat(harness, "codex").status).toBe(0);
		harness.setScenario("agy", "advice");
		expect(ask("--exclude-model", "gpt-6.3-astra").status).toBe(0);
		expect(harness.readCalls("agy")).toHaveLength(6);
		expect(harness.readCalls("codex")).toHaveLength(1);
		expect(summary()).toMatchObject({
			adviceSessions: 2,
			adviceFamilies: 1,
			seats: [
				{ status: "advice" },
				{ status: "advice" },
				{ status: "duplicate" },
				{ status: "missing_id" },
				{ status: "unparsed" },
				{ status: "self_excluded" },
			],
		});
	}, 60_000);

	it("首审中断恢复后用末次基线，Claude 累计回执只计本次模型和费用", () => {
		const { harness, round, ask, summary } = setupReview();
		harness.setScenario("agy", "denied");
		expect(launchSeat(harness, "agy").status).toBe(1);
		harness.setScenario("agy", "ok");
		expect(harness.runLauncher(["resume", "--seat-dir", join(round, "seats", "agy")]).status).toBe(0);
		harness.setScenario("agy", "third");
		harness.setScenario("claude", "auxiliary");
		expect(launchSeat(harness, "claude").status).toBe(0);
		expect(ask().status).toBe(0);
		expect(summary()).toMatchObject({
			adviceSessions: 1,
			adviceFamilies: 1,
			seats: [
				{ status: "none", usage: { inputTokens: 170, cachedInputTokens: 70, outputTokens: 10 } },
				{ status: "advice", costUsd: 0.25, family: "claude:opus", items: [{ tag: "FULL" }] },
			],
		});
	}, 60_000);

	it("快照不可靠、首审中断、本机禁用、续接模型漂移各自留证", () => {
		const { harness, round, ask, summary } = setupReview();
		expect(ask().stderr).toContain("没有首审席位");
		expect(launchSeat(harness, "claude").status).toBe(0);
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: ["claude"] }));
		expect(launchSeat(harness, "codex").status).toBe(0);
		harness.writeMeta("codex", { ...harness.readMeta("codex"), worktreeChangedDuringRun: true });
		harness.setScenario("agy", "denied");
		expect(launchSeat(harness, "agy", ["--seat-name", "first"]).status).toBe(1);
		harness.setScenario("agy", "ok");
		expect(launchSeat(harness, "agy").status).toBe(0);
		harness.setScenario("agy", "drift");
		expect(ask().status).toBe(0);
		expect(summary()).toMatchObject({
			adviceSessions: 0,
			seats: [
				{ status: "model_mismatch" },
				{ status: "disabled" },
				{ status: "snapshot_mismatch" },
				{ status: "interrupted" },
			],
		});
		expect(harness.readCalls("claude")).toHaveLength(1);
		expect(harness.readCalls("codex")).toHaveLength(1);
		const fix = join(round, "fix-review");
		mkdirSync(fix);
		expect(
			harness.runLauncher(["supplement", "--round-dir", fix, "--exclude-model", "gpt-6.3-astra"]).stderr,
		).toContain("修复复审");
	}, 60_000);

	it("失联不重派，格式不符时汇总仍提示核对原文", () => {
		const { harness, round, ask, summary } = setupReview();
		expect(launchSeat(harness, "claude").status).toBe(0);
		expect(ask().status).toBe(0);
		const text = harness.runLauncher(["supplement-summary", "--round-dir", round]).stdout;
		expect(text).toContain("reply.md");
		expect(text).toContain("Claude 报告");
		const path = join(round, "follow-up", "manifest.json");
		const manifest = JSON.parse(readFileSync(path, "utf8"));
		writeFileSync(path, JSON.stringify({ ...manifest, pid: null, seats: [{ seatName: "lost" }] }));
		expect(summary()).toMatchObject({ seats: [{ status: "interrupted" }] });
		expect(ask().status).toBe(2);
		expect(harness.readCalls("claude")).toHaveLength(2);
	}, 60_000);

	it("空围栏和 Claude 旧多模型用量缺证都不产生有效意见", () => {
		const { harness, ask, summary } = setupReview();
		expect(launchSeat(harness, "agy").status).toBe(0);
		harness.setScenario("agy", "empty-fence");
		harness.setScenario("claude", "unknown-baseline");
		expect(launchSeat(harness, "claude").status).toBe(0);
		harness.setScenario("claude", "auxiliary");
		expect(ask().status).toBe(0);
		expect(summary()).toMatchObject({
			adviceSessions: 0,
			adviceFamilies: 0,
			seats: [
				{ status: "unparsed", preview: expect.stringContaining("text") },
				{ status: "model_unknown", observedModels: null },
			],
		});
	}, 60_000);

	it("已占位但尚未冻结时保留原状态，关窗后未派的席位不算迟到", () => {
		const { round, summary } = setupReview();
		const directory = join(round, "follow-up");
		mkdirSync(directory);
		expect(summary("--close")).toMatchObject({ status: "not_frozen" });
		expect(summary()).toMatchObject({ status: "not_frozen" });
		mkdirSync(join(directory, "agy"));
		writeFileSync(join(directory, "manifest.json"), JSON.stringify({ seats: [{ seatName: "agy" }] }));
		writeFileSync(
			join(directory, "agy", "result.json"),
			JSON.stringify({ status: "closed", finishedAt: Date.now() }),
		);
		expect(summary()).toMatchObject({ seats: [{ status: "closed", late: false }] });
	});

	it("首审仍在运行时拒发，追加超时不改交付，不重派", () => {
		const { harness, round, ask, summary } = setupReview();
		expect(launchSeat(harness, "claude").status).toBe(0);
		const meta = harness.readMeta("claude");
		harness.writeMeta("claude", { ...meta, status: "running" });
		expect(ask().status).toBe(2);
		expect(existsSync(join(round, "follow-up"))).toBe(false);
		harness.writeMeta("claude", meta);
		harness.setScenario("claude", "timeout");
		expect(ask("--timeout-ms", "150").status).toBe(0);
		expect(summary()).toMatchObject({ adviceSessions: 0, seats: [{ status: "timeout" }] });
		expect(harness.readMeta("claude")).toEqual(meta);
		expect(ask().status).toBe(2);
	}, 60_000);
});

describe("简化 RVF 审核席位启动器", () => {
	it("三席按固定模型与参数启动，清掉仓库认定的全部身份变量，并从输出里取回会话、实测模型和报告", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		for (const seat of ["codex", "agy", "claude"]) {
			const launched = launchSeat(harness, seat);
			expect(launched.stderr).toBe("");
			expect(launched.status).toBe(0);
		}

		const [codexCall] = harness.readCalls("codex");
		expect(codexCall?.args.slice(0, 7)).toEqual([
			"exec",
			"-c",
			"project_doc_max_bytes=65536",
			"--json",
			"-o",
			join(harness.roundDirectoryPath, "seats", "codex", "invocation-1.last-message.md"),
			"-s",
		]);
		expect(codexCall?.args).not.toContain("-m");
		expect(codexCall?.args).toContain("workspace-write");
		expect(codexCall?.args.at(-1)).toContain("运行环境说明");
		expect(codexCall?.args.at(-1)).toContain("npm --prefix web-ui run e2e");
		expect(codexCall?.args.at(-1)).toContain("--single-process");
		const [agyCall] = harness.readCalls("agy");
		expect(agyCall?.args).toEqual(expect.arrayContaining(["--model", "gemini-4-neon-xhigh", "--mode", "plan"]));
		expect(agyCall?.args.at(-1)).toContain("运行环境说明");
		const agySettings = JSON.parse(
			readFileSync(join(harness.roundDirectoryPath, "seats", "agy", "agy-settings.json"), "utf8"),
		) as { trustedWorkspaces: string[]; permissions: { allow: string[] } };
		expect(agySettings.trustedWorkspaces).toEqual(["/already/trusted", harness.worktreePath]);
		expect(agySettings.permissions.allow).toEqual(
			expect.arrayContaining(["read_file(**)", "view_file", "command(git diff)", "command(echo)"]),
		);
		// 会执行任意程序（rg --pre、git grep -O、测试命令）或会挂起（tail -f）的命令不放行，也不放写入工具和通配。
		expect(
			agySettings.permissions.allow.filter((rule) =>
				/write|replace|run_command|command\((?:\*|rg|git grep|tail|sed|find|npm|node)/.test(rule),
			),
		).toEqual([]);
		const [claudeCall] = harness.readCalls("claude");
		const claudeMeta = harness.readMeta("claude");
		expect(claudeCall?.args).toEqual(
			expect.arrayContaining(["--session-id", claudeMeta.nativeSessionId, "--permission-mode", "bypassPermissions"]),
		);

		for (const call of [codexCall, agyCall, claudeCall]) {
			expect(call?.cwd).toBe(harness.worktreePath);
			for (const name of IDENTITY_VARIABLES_REVIEWERS_MUST_NOT_INHERIT) expect(call?.env[name]).toBeUndefined();
			expect(call?.env.KANBAN_ALLOW_FULL_TEST_SUITE).toBeUndefined();
			expect(call?.env.KANBAN_RVF_REVIEWER_SESSION).toBe("1");
			expect(call?.env[KEPT_RUNTIME_CLI_PATH_VARIABLE]).toBe("/opt/kanban/bound-cli");
			expect(call?.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("login-token-kept");
		}

		const codexMeta = harness.readMeta("codex");
		expect(codexMeta).toMatchObject({
			status: "delivered",
			nativeSessionId: "codex-thread-1",
			observedModels: ["gpt-6.3-astra (ultra)"],
			worktreeChangedDuringRun: false,
		});
		expect(codexMeta.removedEnvironmentKeys).toEqual(
			expect.arrayContaining(IDENTITY_VARIABLES_REVIEWERS_MUST_NOT_INHERIT),
		);
		expect(readFileSync(join(harness.roundDirectoryPath, "seats", "codex", "report.md"), "utf8")).toBe(
			"Codex 完整报告",
		);
		expect(harness.readMeta("agy")).toMatchObject({
			status: "delivered",
			nativeSessionId: "agy-conversation-1",
			observedModels: ["gemini-4-neon-xhigh"],
		});
		expect(claudeMeta).toMatchObject({ status: "delivered", observedModels: ["claude-opus-5-5"] });

		const { json, markdown } = readSummary(harness);
		expect(json).toMatchObject({ dispatched: 3, delivered: 3, degraded: false });
		expect(json.seats.find((seat) => seat.seatName === "claude")?.costUsd).toBe(1.25);
		// Antigravity 的 input_tokens 不含缓存读取，汇总时加回。
		expect(json.seats.find((seat) => seat.seatName === "agy")?.usage).toMatchObject({
			inputTokens: 3500,
			cachedInputTokens: 1500,
			lowerBound: false,
		});
		expect(markdown).toContain("派出 3 席，交付 3 席。");
		expect(markdown).not.toContain("降级");
	}, 60_000);

	it("交付判定只看完成事件与 CLI 错误：正文提到额度或 401 不算不可用，可恢复的错误事件不否决交付，没有完成事件不算交付", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		harness.setScenario("codex", "short-401");
		expect(launchSeat(harness, "codex", ["--seat-name", "short-401"]).status).toBe(0);
		expect(harness.readMeta("short-401").status).toBe("delivered");

		harness.setScenario("codex", "transient-error");
		expect(launchSeat(harness, "codex", ["--seat-name", "transient-error"]).status).toBe(0);
		expect(harness.readMeta("transient-error").status).toBe("delivered");

		harness.setScenario("codex", "no-turn-completed");
		expect(launchSeat(harness, "codex", ["--seat-name", "no-turn-completed"]).status).toBe(1);
		expect(harness.readMeta("no-turn-completed")).toMatchObject({
			status: "interrupted",
			statusReason: "没有看到回合完成事件",
		});

		harness.setScenario("agy", "denied-partial");
		expect(launchSeat(harness, "agy", ["--seat-name", "denied-partial"]).status).toBe(1);
		const deniedMeta = harness.readMeta("denied-partial");
		expect(deniedMeta.status).toBe("interrupted");
		expect(deniedMeta.statusReason).toContain("被拒命令：sed -n 1,5p source.txt");
		expect(existsSync(join(harness.roundDirectoryPath, "seats", "denied-partial", "report.md"))).toBe(false);

		harness.setScenario("agy", "object-error");
		expect(launchSeat(harness, "agy", ["--seat-name", "object-error"]).status).toBe(1);
		expect(harness.readMeta("object-error")).toMatchObject({ status: "interrupted" });
		expect(harness.readMeta("object-error").statusReason).toContain("boom");

		harness.setScenario("claude", "quota");
		expect(launchSeat(harness, "claude").status).toBe(1);
		expect(harness.readMeta("claude")).toMatchObject({ status: "unavailable", observedModels: null });

		// CLI 自己报的认证失败算不可用；被拒命令里碰巧出现 quota 只是中断，原会话还能续接。
		harness.setScenario("codex", "auth-failed");
		expect(launchSeat(harness, "codex", ["--seat-name", "auth-failed"]).status).toBe(1);
		expect(harness.readMeta("auth-failed").status).toBe("unavailable");
		harness.setScenario("agy", "denied-quota");
		expect(launchSeat(harness, "agy", ["--seat-name", "denied-quota"]).status).toBe(1);
		expect(harness.readMeta("denied-quota")).toMatchObject({ status: "interrupted" });
		expect(harness.readMeta("denied-quota").statusReason).toContain("quota-notes.md");
	}, 60_000);

	it("中断后续接沿用原生会话；agy 续接的用量不重复累加；不足 2 席时标为降级，审核者改动工作树（含只改暂存区）会被标出", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		harness.setScenario("codex", "empty");
		harness.setScenario("agy", "denied");
		expect(launchSeat(harness, "codex").status).toBe(1);
		expect(launchSeat(harness, "agy").status).toBe(1);
		expect(harness.readMeta("codex")).toMatchObject({
			status: "interrupted",
			statusReason: "退出为零但没有报告",
			nativeSessionId: "codex-thread-1",
		});
		expect(harness.readMeta("agy").statusReason).toContain("无头模式自动拒绝了权限：command");

		let summary = readSummary(harness);
		expect(summary.json).toMatchObject({ dispatched: 2, delivered: 0, degraded: true });
		expect(summary.markdown).toContain("交付不足 2 席");

		const relaunched = launchSeat(harness, "codex");
		expect(relaunched.status).toBe(2);
		expect(relaunched.stderr).toContain("续接用 resume");

		harness.setScenario("codex", "ok");
		expect(
			harness.runLauncher(["resume", "--seat-dir", join(harness.roundDirectoryPath, "seats", "codex")]).status,
		).toBe(0);
		const resumeCall = harness.readCalls("codex").at(-1);
		expect(resumeCall?.args.slice(0, 2)).toEqual(["exec", "resume"]);
		expect(resumeCall?.args).toEqual(expect.arrayContaining(['sandbox_mode="workspace-write"', "codex-thread-1"]));
		expect(resumeCall?.args.at(-1)).toContain("中断原因：退出为零但没有报告");
		expect(resumeCall?.args.at(-1)).toContain("运行环境说明");
		expect(resumeCall?.args.at(-1)).toContain("npm --prefix web-ui run e2e");
		expect(resumeCall?.args.at(-2)).toBe("codex-thread-1");
		expect(harness.readMeta("codex").invocations.map((entry) => entry.kind)).toEqual(["launch", "resume"]);

		harness.setScenario("agy", "ok");
		expect(
			harness.runLauncher(["resume", "--seat-dir", join(harness.roundDirectoryPath, "seats", "agy")]).status,
		).toBe(0);
		const agyResumeCall = harness.readCalls("agy").at(-1);
		expect(agyResumeCall?.args.slice(0, 2)).toEqual(["--conversation", "agy-conversation-1"]);
		expect(agyResumeCall?.args.at(-1)).toContain("运行环境说明");

		harness.setScenario("claude", "edit");
		expect(launchSeat(harness, "claude", ["--claude-permission-mode", "bypass_all_permission_prompts"]).status).toBe(
			0,
		);
		expect(harness.readCalls("claude").at(-1)?.args).toEqual(
			expect.arrayContaining(["--permission-mode", "bypassPermissions"]),
		);
		expect(harness.readMeta("claude")).toMatchObject({ status: "delivered", worktreeChangedDuringRun: true });

		// 已暂存与未暂存都有修改（MM）时，审核者只换掉暂存版本、把工作文件还原，状态与工作区 diff 都不变。
		writeFileSync(join(harness.worktreePath, "source.txt"), "暂存的修改\n");
		harness.repository.runGit(["add", "source.txt"]);
		writeFileSync(join(harness.worktreePath, "source.txt"), "工作区的修改\n");
		harness.setScenario("claude", "stage-only");
		expect(launchSeat(harness, "claude", ["--seat-name", "claude-2"]).status).toBe(0);
		expect(harness.readMeta("claude-2")).toMatchObject({ status: "delivered", worktreeChangedDuringRun: true });

		summary = readSummary(harness);
		expect(summary.json).toMatchObject({ dispatched: 4, delivered: 4, degraded: false });
		expect(summary.json.seats.find((seat) => seat.seatName === "codex")).toMatchObject({ launches: 1, resumes: 1 });
		// agy 续接后 result.usage 已累计首发，取最后一次，不再相加。
		expect(summary.json.seats.find((seat) => seat.seatName === "agy")?.usage).toMatchObject({
			inputTokens: 9000,
			cachedInputTokens: 4000,
			outputTokens: 300,
			lowerBound: false,
		});
		expect(summary.markdown).toContain("**有变化**");
	}, 60_000);

	it("启动器在子进程结束前退出时，续接从已落盘的输出补回会话 ID，补算结束指纹，并把那次调用收口", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		harness.setScenario("codex", "empty");
		expect(launchSeat(harness, "codex").status).toBe(1);
		const abandoned = harness.readMeta("codex");
		const [firstInvocation] = abandoned.invocations;
		if (!firstInvocation) throw new Error("缺少首次调用记录");
		harness.writeMeta("codex", {
			...abandoned,
			status: "running",
			statusReason: null,
			nativeSessionId: null,
			invocations: [
				{
					...firstInvocation,
					status: "running",
					statusReason: null,
					finishedAt: null,
					worktreeFingerprintAfter: null,
					pid: 2 ** 22 + 7,
				},
			],
		});
		expect(readSummary(harness).json.seats[0]?.durationMs).toBeNull();
		// 被丢下的那次调用期间，工作树发生了改动。
		writeFileSync(join(harness.worktreePath, "abandoned-run-edit.txt"), "中断那次运行留下的文件\n");

		harness.setScenario("codex", "ok");
		const resumed = harness.runLauncher(["resume", "--seat-dir", join(harness.roundDirectoryPath, "seats", "codex")]);
		expect(resumed.stderr).toBe("");
		expect(resumed.status).toBe(0);
		expect(harness.readCalls("codex").at(-1)?.args).toContain("codex-thread-1");
		const recovered = harness.readMeta("codex");
		expect(recovered).toMatchObject({ status: "delivered", worktreeChangedDuringRun: true });
		expect(recovered.invocations[0]).toMatchObject({
			status: "interrupted",
			statusReason: "启动器在子进程结束前退出",
		});
	}, 60_000);

	it("参数校验：未知选项、非法权限档报错；修复复审目录可用 --min-delivered 1 汇总", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		const unknownOption = launchSeat(harness, "codex", ["--dry_run", "x"]);
		expect(unknownOption.status).toBe(2);
		expect(unknownOption.stderr).toContain("launch 不接受 --dry_run");
		const badMode = launchSeat(harness, "claude", ["--claude-permission-mode", "yolo"]);
		expect(badMode.status).toBe(2);
		expect(badMode.stderr).toContain("--claude-permission-mode 只能是");

		expect(launchSeat(harness, "codex").status).toBe(0);
		expect(readSummary(harness).json).toMatchObject({ delivered: 1, degraded: true });
		const single = readSummary(harness, ["--min-delivered", "1"]);
		expect(single.json).toMatchObject({ delivered: 1, degraded: false });
		expect(single.markdown).not.toContain("降级");
	}, 60_000);

	it("支持 --profile backup 当代异家族补位与 --model/--effort 覆盖，resume 保留实配模型且 seats 输出各席状态", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		// 1. Antigravity backup profile（Gemini 4 Carbon · high）中断后续接，launcher 与 resume 都保持 gemini-4-carbon-high · high
		harness.setScenario("agy", "denied");
		const backupLaunch = launchSeat(harness, "agy", ["--profile", "backup", "--seat-name", "agy-carbon"]);
		expect(backupLaunch.status).toBe(1);
		const [firstBackupCall] = harness.readCalls("agy");
		expect(firstBackupCall?.args).toEqual(
			expect.arrayContaining(["--model", "gemini-4-carbon-high", "--effort", "high", "--mode", "plan"]),
		);
		expect(harness.readMeta("agy-carbon")).toMatchObject({
			requestedProfile: "backup",
			requestedModel: "gemini-4-carbon-high",
			requestedEffort: "high",
			observedModels: ["gemini-4-carbon-high"],
			status: "interrupted",
		});

		const seatDir = join(harness.roundDirectoryPath, "seats", "agy-carbon");
		const resumeDryRun = harness.runLauncher(["resume", "--seat-dir", seatDir, "--dry-run"]);
		expect(resumeDryRun.status).toBe(0);
		expect((JSON.parse(resumeDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining([
				"--conversation",
				"agy-conversation-1",
				"--model",
				"gemini-4-carbon-high",
				"--effort",
				"high",
			]),
		);

		harness.setScenario("agy", "ok");
		const backupResume = harness.runLauncher(["resume", "--seat-dir", seatDir]);
		expect(backupResume.status).toBe(0);
		const secondBackupCall = harness.readCalls("agy").at(-1);
		expect(secondBackupCall?.args).toEqual(
			expect.arrayContaining([
				"--conversation",
				"agy-conversation-1",
				"--model",
				"gemini-4-carbon-high",
				"--effort",
				"high",
			]),
		);
		expect(harness.readMeta("agy-carbon")).toMatchObject({
			status: "delivered",
			requestedModel: "gemini-4-carbon-high",
			requestedEffort: "high",
			observedModels: ["gemini-4-carbon-high"],
		});

		// 2. 显式 --model / --effort 覆盖（含 agy 模型尾缀自动对齐 effort）与非法/无同代补位 profile 校验
		const agyOverrideDryRun = launchSeat(harness, "agy", ["--model", "gemini-4-neon-high", "--dry-run"]);
		expect(agyOverrideDryRun.status).toBe(0);
		expect((JSON.parse(agyOverrideDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["--model", "gemini-4-neon-high", "--effort", "high"]),
		);

		const codexOverrideDryRun = launchSeat(harness, "codex", [
			"--model",
			"gpt-6.3-astra",
			"--effort",
			"medium",
			"--dry-run",
		]);
		expect(codexOverrideDryRun.status).toBe(0);
		expect((JSON.parse(codexOverrideDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.3-astra", 'model_reasoning_effort="medium"']),
		);

		const unsupportedCodexBackup = launchSeat(harness, "codex", ["--profile", "backup", "--dry-run"]);
		expect(unsupportedCodexBackup.status).toBe(2);
		expect(unsupportedCodexBackup.stderr).toContain("codex 席当前无同代异家族 backup 模型");

		const unsupportedClaudeBackup = launchSeat(harness, "claude", ["--profile", "backup", "--dry-run"]);
		expect(unsupportedClaudeBackup.status).toBe(2);
		expect(unsupportedClaudeBackup.stderr).toContain("claude 席未定义 backup profile");

		const invalidProfile = launchSeat(harness, "codex", ["--profile", "custom", "--dry-run"]);
		expect(invalidProfile.status).toBe(2);
		expect(invalidProfile.stderr).toContain("--profile 只能是 default、backup");

		// agy 显式 --effort 与模型尾缀冲突，及原型属性名 --seat constructor 均须在启动前以退出码 2 拒绝
		const agyDefaultConflict = launchSeat(harness, "agy", ["--effort", "high", "--dry-run"]);
		expect(agyDefaultConflict.status).toBe(2);
		expect(agyDefaultConflict.stderr).toContain("冲突");

		const agyExplicitConflict = launchSeat(harness, "agy", [
			"--model",
			"gemini-4-neon-high",
			"--effort",
			"xhigh",
			"--dry-run",
		]);
		expect(agyExplicitConflict.status).toBe(2);
		expect(agyExplicitConflict.stderr).toContain("冲突");

		const protoSeat = launchSeat(harness, "constructor", ["--dry-run"]);
		expect(protoSeat.status).toBe(2);
		expect(protoSeat.stderr).toContain("--seat 只能是 codex、agy、claude");
		expect(existsSync(join(harness.roundDirectoryPath, "seats", "constructor"))).toBe(false);

		// 3. seats 只读查询输出默认与补位配置（含 PATH 缺 CLI 时的 missing_cli 判定，绝不出现 gpt-6.2-*）
		const seatsJsonRun = harness.runLauncher(["seats", "--json"]);
		expect(seatsJsonRun.status).toBe(0);
		const seatsReport = JSON.parse(seatsJsonRun.stdout) as {
			seats: {
				seat: string;
				defaultModel: string | null;
				backupModel: string | null;
				backupEffort: string | null;
				modelSource: string;
				availability: string;
				backupAvailability: string | null;
			}[];
		};
		expect(seatsReport.seats).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					seat: "codex",
					defaultModel: null,
					backupModel: null,
					backupEffort: null,
					availability: "available",
					backupAvailability: null,
				}),
				expect.objectContaining({
					seat: "agy",
					defaultModel: "gemini-4-neon-xhigh",
					backupModel: "gemini-4-carbon-high",
					backupEffort: "high",
					modelSource: "dynamic",
					availability: "available",
					backupAvailability: "available",
				}),
				expect.objectContaining({
					seat: "claude",
					backupModel: null,
					availability: "available",
					backupAvailability: null,
				}),
			]),
		);
		const seatsMarkdownRun = harness.runLauncher(["seats"]);
		expect(seatsMarkdownRun.status).toBe(0);
		expect(seatsMarkdownRun.stdout).toContain("gemini-4-carbon-high · high");
		expect(seatsMarkdownRun.stdout).not.toContain("gpt-6.2-astra");
		expect(seatsMarkdownRun.stdout).not.toContain("gpt-6.2-sol");
		expect(seatsMarkdownRun.stdout).toContain("当前可用提供方：codex、agy、claude（3 家）。");

		const emptyPathEnv = fixture.createIsolatedChildProcessEnvironment({
			PATH: "",
			CODEX_HOME: join(fixture.fixtureRootDirectoryPath, "empty-codex-home"),
			KANBAN_RVF_REVIEWER_PREFERENCES_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-preferences.json"),
			KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-cache.json"),
			KANBAN_RVF_MODEL_DISCOVERY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "unused-model-cache.json"),
		});
		const missingCliSeats = spawnSync(process.execPath, [launcherScriptPath, "seats", "--json"], {
			env: emptyPathEnv,
			encoding: "utf8",
		});
		expect(missingCliSeats.status).toBe(0);
		const parsedMissingCli = JSON.parse(missingCliSeats.stdout) as {
			seats: {
				seat: string;
				availability: string;
				backupAvailability: string | null;
				inferredDefaultModel: string | null;
				modelSource: string;
				reason: string | null;
			}[];
		};
		expect(parsedMissingCli.seats.every((entry) => entry.availability === "missing_cli")).toBe(true);
		expect(parsedMissingCli.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			backupAvailability: "missing_cli",
			modelSource: "fallback",
		});
		expect(parsedMissingCli.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			inferredDefaultModel: null,
			modelSource: "fallback",
		});
	}, 60_000);

	it("动态解析 agy models（Neon↔Carbon 互为对照、最高 effort 择优、短 TTL 缓存）与换代自动升级", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);
		const readAgyModelsCallCount = (): number => {
			const callsPath = join(harness.controlDirectoryPath, "agy.models.calls.jsonl");
			if (!existsSync(callsPath)) return 0;
			return readFileSync(callsPath, "utf8").trim().split("\n").filter(Boolean).length;
		};

		// 1. 首次 seats 探测 agy models 写入短 TTL 缓存，第二次命中缓存不再重复调用 agy models
		const firstSeats = harness.runLauncher(["seats", "--json"]);
		expect(firstSeats.status).toBe(0);
		expect(readAgyModelsCallCount()).toBe(1);
		const secondSeats = harness.runLauncher(["seats", "--json"]);
		expect(secondSeats.status).toBe(0);
		expect(readAgyModelsCallCount()).toBe(1);

		// 2. --profile backup 支持 --exclude-model 实现 Neon ↔ Carbon 互为对照
		const backupWhenMainCarbon = launchSeat(harness, "agy", [
			"--profile",
			"backup",
			"--exclude-model",
			"gemini-4-carbon-high",
			"--dry-run",
		]);
		expect(backupWhenMainCarbon.status).toBe(0);
		expect(JSON.parse(backupWhenMainCarbon.stdout) as { args: string[]; modelSource: string }).toMatchObject({
			modelSource: "dynamic",
			args: expect.arrayContaining(["--model", "gemini-4-neon-xhigh", "--effort", "xhigh"]),
		});

		const backupWhenMainNeon = launchSeat(harness, "agy", [
			"--profile",
			"backup",
			"--exclude-model",
			"gemini-4-neon-medium",
			"--dry-run",
		]);
		expect(backupWhenMainNeon.status).toBe(0);
		expect((JSON.parse(backupWhenMainNeon.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["--model", "gemini-4-carbon-high", "--effort", "high"]),
		);

		// 3. 模拟模型换代到 Gemini 5（含旧代 Gemini 4 共存）：自动升级到 5 代最高 effort 并过滤旧代
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "custom");
		writeFileSync(
			join(harness.controlDirectoryPath, "agy.models.stdout"),
			[
				"Fetching available models...",
				"gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
				"gemini-4-carbon-high\tGemini 4 Carbon (High)",
				"gemini-5-neon-high\tGemini 5 Neon (High)",
				"gemini-5-neon-xhigh\tGemini 5 Neon (XHigh)",
				"gemini-5-carbon-medium\tGemini 5 Carbon (Medium)",
				"gemini-5-carbon-high\tGemini 5 Carbon (High)",
				"gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
				"claude-opus-6-0-high\tClaude Opus 6.0 (High)",
			].join("\n") + "\n",
		);
		const gen5SeatsRun = harness.runLauncher(["seats", "--json"], { KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" });
		expect(gen5SeatsRun.status).toBe(0);
		const gen5Seats = JSON.parse(gen5SeatsRun.stdout) as {
			seats: {
				seat: string;
				defaultModel: string;
				backupModel: string;
				latestGeneration: string;
				modelSource: string;
			}[];
		};
		expect(gen5Seats.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			defaultModel: "gemini-5-neon-xhigh",
			backupModel: "gemini-5-carbon-high",
			latestGeneration: "5",
			modelSource: "dynamic",
		});

		const gen5BackupDryRun = harness.runLauncher(
			[
				"launch",
				"--seat",
				"agy",
				"--profile",
				"backup",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
				"--dry-run",
			],
			{ KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" },
		);
		expect(gen5BackupDryRun.status).toBe(0);
		expect((JSON.parse(gen5BackupDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["--model", "gemini-5-carbon-high", "--effort", "high"]),
		);

		// 4. 若最新 5 代仅有单家族，绝不回退 4 代作为补位
		writeFileSync(
			join(harness.controlDirectoryPath, "agy.models.stdout"),
			["gemini-4-carbon-high\tGemini 4 Carbon (High)", "gemini-5-neon-xhigh\tGemini 5 Neon (XHigh)"].join("\n") +
				"\n",
		);
		const singleFamilyGen5 = JSON.parse(
			harness.runLauncher(["seats", "--json"], { KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" }).stdout,
		) as { seats: { seat: string; defaultModel: string; backupModel: string | null }[] };
		expect(singleFamilyGen5.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			defaultModel: "gemini-5-neon-xhigh",
			backupModel: null,
		});
	}, 60_000);

	it("Codex models_cache.json 按版本严格拒绝上一代 gpt-6.2-*，支持同代异家族与配置滞后提示", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		// 1. 仅存在 6.3 单家族 + 多个 6.2/6.1 旧代与隐藏模型 -> 严格拒绝 6.2，backupModel 为 null
		writeFileSync(
			join(harness.codexHomePath, "config.toml"),
			'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "xhigh"\n',
		);
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
					{
						slug: "gpt-6.2-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.2-astra",
						visibility: "list",
						priority: 3,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-reserve",
						visibility: "hide",
						priority: 4,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{ slug: "codex-auto-review", visibility: "hide", priority: 5 },
				],
			}),
		);
		const seats63Single = harness.runLauncher(["seats", "--json"]);
		expect(seats63Single.status).toBe(0);
		const parsed63Single = JSON.parse(seats63Single.stdout) as {
			seats: {
				seat: string;
				defaultModel: string | null;
				inferredDefaultModel: string | null;
				backupModel: string | null;
				latestGeneration: string | null;
				modelSource: string;
				staleConfigWarning: string | null;
			}[];
		};
		expect(parsed63Single.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			defaultModel: null,
			inferredDefaultModel: "gpt-6.3-astra",
			backupModel: null,
			latestGeneration: "6.3",
			modelSource: "dynamic",
			staleConfigWarning: null,
		});
		expect(seats63Single.stdout).not.toContain("gpt-6.2-astra");
		expect(seats63Single.stdout).not.toContain("gpt-6.2-sol");

		const rejectedCodexBackup = launchSeat(harness, "codex", ["--profile", "backup", "--dry-run"]);
		expect(rejectedCodexBackup.status).toBe(2);
		expect(rejectedCodexBackup.stderr).toContain("已禁止回退上一代模型");

		// 2. config.toml 固定旧代模型时输出滞后告警
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.2-sol"\n');
		const staleSeatsMd = harness.runLauncher(["seats"]);
		expect(staleSeatsMd.status).toBe(0);
		expect(staleSeatsMd.stdout).toContain("低于缓存最高当代 6.3");

		// 3. 未来同代出现第二家族（gpt-6.3-sol）时自动识别为当代异家族补位
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
					{
						slug: "gpt-6.3-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "xhigh" }],
					},
					{
						slug: "gpt-6.2-sol",
						visibility: "list",
						priority: 3,
						supported_reasoning_levels: [{ effort: "high" }],
					},
				],
			}),
		);
		const seats63Dual = JSON.parse(harness.runLauncher(["seats", "--json"]).stdout) as {
			seats: { seat: string; backupModel: string | null; backupEffort: string | null; modelSource: string }[];
		};
		expect(seats63Dual.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			backupModel: "gpt-6.3-sol",
			backupEffort: "xhigh",
			modelSource: "dynamic",
		});
		const codexDualBackupDryRun = launchSeat(harness, "codex", ["--profile", "backup", "--dry-run"]);
		expect(codexDualBackupDryRun.status).toBe(0);
		expect((JSON.parse(codexDualBackupDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.3-sol", 'model_reasoning_effort="xhigh"']),
		);
	}, 60_000);

	it("离线/探测失败安全回退到当代基线，且 seats --exclude-model 按可用方自动推荐 ≥2 异模型组合", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{ slug: "gpt-6.3-astra", visibility: "list", priority: 1 },
					{ slug: "gpt-6.2-astra", visibility: "list", priority: 2 },
				],
			}),
		);

		// 1. agy models 离线失败 -> 自动安全回退到 gemini-4-neon-xhigh / gemini-4-carbon-high（source=fallback）
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "fail");
		const offlineSeats = JSON.parse(
			harness.runLauncher(["seats", "--json"], { KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" }).stdout,
		) as {
			seats: { seat: string; defaultModel: string | null; backupModel: string | null; modelSource: string }[];
		};
		expect(offlineSeats.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			defaultModel: "gemini-4-neon-xhigh",
			backupModel: "gemini-4-carbon-high",
			modelSource: "fallback",
		});

		// 恢复 agy models 正常返回，并禁用 claude 模拟仅 codex + agy 可用场景
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "default");
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "本机不登录" } }));

		// 2. 主 Agent 为 agy Neon（即使 effort 不同为 high）-> 推荐 codex 默认 + agy Carbon 补位
		const excludeNeon = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-4-neon-high", "--json"]).stdout,
		) as {
			excludedModel: string;
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string; seatName: string; model: string | null }[];
		};
		expect(excludeNeon.excludedModel).toBe("gemini-4-neon-high");
		expect(excludeNeon.recommendedDegraded).toBe(false);
		expect(excludeNeon.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", profile: "default", seatName: "codex" }),
			expect.objectContaining({
				seat: "agy",
				profile: "backup",
				seatName: "agy-carbon",
				model: "gemini-4-carbon-high",
			}),
		]);

		// 3. 主 Agent 为 agy Carbon -> 推荐 codex 默认 + agy Neon 默认
		const excludeCarbon = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-4-carbon-high", "--json"]).stdout,
		) as {
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string; model: string | null }[];
		};
		expect(excludeCarbon.recommendedDegraded).toBe(false);
		expect(excludeCarbon.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", profile: "default" }),
			expect.objectContaining({ seat: "agy", profile: "default", model: "gemini-4-neon-xhigh" }),
		]);

		// 4. 主 Agent 为 codex gpt-6.3-astra 且 claude 禁用 -> 从 agy 选 Neon + Carbon 两席当代异模型
		const excludeCodex = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gpt-6.3-astra", "--json"]).stdout,
		) as {
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string; model: string | null }[];
		};
		expect(excludeCodex.recommendedDegraded).toBe(false);
		expect(excludeCodex.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "agy", profile: "default", model: "gemini-4-neon-xhigh" }),
			expect.objectContaining({ seat: "agy", profile: "backup", model: "gemini-4-carbon-high" }),
		]);

		// 5. 三家均可用且主 Agent 为 codex -> 仅选跨 provider 默认席（agy + claude），不再同源补位
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: {} }));
		const excludeCodexThreeProviders = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gpt-6.3-astra", "--json"]).stdout,
		) as {
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string }[];
		};
		expect(excludeCodexThreeProviders.recommendedDegraded).toBe(false);
		expect(excludeCodexThreeProviders.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "agy", profile: "default" }),
			expect.objectContaining({ seat: "claude", profile: "default" }),
		]);

		// 6. 空白 --exclude-model 以退出码 2 拒绝
		const emptyExclude = harness.runLauncher(["seats", "--exclude-model", "   "]);
		expect(emptyExclude.status).toBe(2);
		expect(emptyExclude.stderr).toContain("--exclude-model 不能为空");
	}, 60_000);

	it("RVF 边界回归：缓存滞后拒旧代、自审严防、跨 provider 优先补位、effort 降档、坏缓存自愈与禁用/缺 CLI 落盘", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		// F1: config.toml 为 6.3，但 models_cache.json 滞后仅含 6.2 -> 绝不选 gpt-6.2-sol
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.2-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.2-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "high" }],
					},
				],
			}),
		);
		const staleCacheSeats = JSON.parse(harness.runLauncher(["seats", "--json"]).stdout) as {
			seats: {
				seat: string;
				backupModel: string | null;
				latestGeneration: string | null;
				staleConfigWarning: string | null;
			}[];
		};
		expect(staleCacheSeats.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			backupModel: null,
			latestGeneration: "6.3",
		});
		expect(staleCacheSeats.seats.find((entry) => entry.seat === "codex")?.staleConfigWarning).toContain(
			"已跳过旧代缓存补位",
		);
		expect(launchSeat(harness, "codex", ["--profile", "backup", "--dry-run"]).status).toBe(2);

		// F3: 无 config.toml 且目录默认 priority=1 是旧代 gpt-6.2-sol、6.3 仅单家族 gpt-6.3-astra
		// -> inferredDefaultModel 如实标 gpt-6.2-sol + 滞后告警，不开放 backup，推荐显式升代到 gpt-6.3-astra
		writeFileSync(join(harness.codexHomePath, "config.toml"), "");
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.2-sol",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
				],
			}),
		);
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用" } }));
		const staleNativeDefault = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-4-neon-high", "--json"]).stdout,
		) as {
			seats: {
				seat: string;
				inferredDefaultModel: string | null;
				defaultIsStaleGeneration: boolean;
				backupModel: string | null;
				staleConfigWarning: string | null;
			}[];
			recommendedSeats: { seat: string; profile: string; model: string | null; effort: string | null }[];
		};
		expect(staleNativeDefault.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			inferredDefaultModel: "gpt-6.2-sol",
			defaultIsStaleGeneration: true,
			backupModel: null,
		});
		expect(staleNativeDefault.seats.find((entry) => entry.seat === "codex")?.staleConfigWarning).toContain(
			"gpt-6.2-sol",
		);
		expect(staleNativeDefault.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", profile: "explicit_model", model: "gpt-6.3-astra", effort: "xhigh" }),
			expect.objectContaining({ seat: "agy", profile: "backup", model: "gemini-4-carbon-high" }),
		]);

		// F2: Codex 未知默认模型（缺缓存与 config）时保守排除自审；Claude 短别名/[1m]/日期后缀均可识别排除；
		// launch 默认席带 --exclude-model 时拒绝同家族自审
		writeFileSync(join(harness.codexHomePath, "models_cache.json"), "{invalid json");
		const unknownCodexExcluded = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gpt-6.3-astra", "--json"]).stdout,
		) as {
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string; model: string | null }[];
		};
		expect(unknownCodexExcluded.recommendedDegraded).toBe(false);
		expect(unknownCodexExcluded.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "agy", profile: "default", model: "gemini-4-neon-xhigh" }),
			expect.objectContaining({ seat: "agy", profile: "backup", model: "gemini-4-carbon-high" }),
		]);
		expect(launchSeat(harness, "codex", ["--exclude-model", "gpt-6.3-astra", "--dry-run"]).status).toBe(2);
		expect(launchSeat(harness, "agy", ["--exclude-model", "gemini-4-neon-medium", "--dry-run"]).status).toBe(2);

		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { codex: "禁用" } }));
		for (const claudeAlias of ["opus", "opus[1m]", "opusplan", "claude-opus-5[1m]", "claude-opus-5-5-20261101"]) {
			const excludedClaude = JSON.parse(
				harness.runLauncher(["seats", "--exclude-model", claudeAlias, "--json"]).stdout,
			) as { recommendedSeats: { seat: string }[] };
			expect(excludedClaude.recommendedSeats.some((item) => item.seat === "claude")).toBe(false);
			expect(launchSeat(harness, "claude", ["--exclude-model", claudeAlias, "--dry-run"]).status).toBe(2);
		}

		// F4: Codex 有同代双家族且 agy Carbon 也可用、主 Agent 为 Neon 时，第二阶段优先跨 provider 选 agy-carbon（而非 codex-sol）
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用" } }));
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
					{
						slug: "gpt-6.3-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
					{
						slug: "gpt-6.3-terra",
						visibility: "list",
						priority: 3,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
				],
			}),
		);
		const crossProviderPriority = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-4-neon-xhigh", "--json"]).stdout,
		) as { recommendedSeats: { seat: string; profile: string; model: string | null }[] };
		expect(crossProviderPriority.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", profile: "default" }),
			expect.objectContaining({ seat: "agy", profile: "backup", model: "gemini-4-carbon-high" }),
		]);

		// F7: --profile backup 与显式 --model 组合可正常工作
		const codexBackupExplicit = launchSeat(harness, "codex", [
			"--profile",
			"backup",
			"--model",
			"gpt-6.3-sol",
			"--dry-run",
		]);
		expect(codexBackupExplicit.status).toBe(0);
		expect((JSON.parse(codexBackupExplicit.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.3-sol"]),
		);

		// F11: 第三阶段 Codex 显式模型推荐命令包含 --effort
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用", agy: "禁用" } }));
		const codexThirdFamilyMd = harness.runLauncher(["seats", "--exclude-model", "gpt-6.3-sol"]);
		expect(codexThirdFamilyMd.status).toBe(0);
		expect(codexThirdFamilyMd.stdout).toContain(
			"--seat codex --model gpt-6.3-terra --effort xhigh --seat-name codex-terra",
		);

		// F5: Codex 默认席（null 键）命中不可用缓存后，第三阶段绝不以显式模型名绕过缓存再次推荐 gpt-6.3-astra
		const availabilityCachePath = join(fixture.fixtureRootDirectoryPath, "isolated-f5-f6-cache.json");
		harness.setScenario("codex", "auth-failed");
		const codexFail = harness.runLauncher(
			[
				"launch",
				"--seat",
				"codex",
				"--seat-name",
				"codex-f5",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
			],
			{ KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: availabilityCachePath },
		);
		expect(codexFail.status).toBe(1);
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
					{
						slug: "gpt-6.3-sol",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
				],
			}),
		);
		const codexCachedNoBypass = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "claude-opus-5-5", "--json"], {
				KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: availabilityCachePath,
			}).stdout,
		) as { recommendedDegraded: boolean; recommendedSeats: { seat: string; model: string | null }[] };
		expect(codexCachedNoBypass.recommendedDegraded).toBe(true);
		expect(codexCachedNoBypass.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", model: "gpt-6.3-sol" }),
		]);

		// F6: agy Neon xhigh 命中不可用缓存时，推荐自动降档至同家族仍可用的 gemini-4-neon-high
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用", codex: "禁用" } }));
		const agyXhighCachePath = join(fixture.fixtureRootDirectoryPath, "isolated-agy-xhigh-cache.json");
		const launcherModuleTestEnv = fixture.createIsolatedChildProcessEnvironment({
			KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: agyXhighCachePath,
		});
		const seedAgyCache = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`const m = await import(${JSON.stringify(launcherScriptPath)}); m.recordSeatUnavailableCacheEntry("agy", "quota", process.env, Date.now(), "gemini-4-neon-xhigh");`,
			],
			{ env: launcherModuleTestEnv, encoding: "utf8" },
		);
		expect(seedAgyCache.status).toBe(0);
		const agyLowerEffortFallback = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gpt-6.3-astra", "--json"], {
				KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: agyXhighCachePath,
			}).stdout,
		) as {
			recommendedDegraded: boolean;
			recommendedSeats: { seat: string; profile: string; model: string | null; effort: string | null }[];
		};
		expect(agyLowerEffortFallback.recommendedDegraded).toBe(false);
		expect(agyLowerEffortFallback.recommendedSeats).toEqual([
			expect.objectContaining({
				seat: "agy",
				profile: "explicit_model",
				model: "gemini-4-neon-high",
				effort: "high",
			}),
			expect.objectContaining({ seat: "agy", profile: "backup", model: "gemini-4-carbon-high", effort: "high" }),
		]);

		// F8: codex 本机禁用或 PATH 缺 CLI 时，launch --profile backup 正常落盘 unavailable（退出码 1）而非崩溃退出码 2
		const disabledBackupLaunch = launchSeat(harness, "codex", [
			"--profile",
			"backup",
			"--seat-name",
			"codex-disabled-bk",
		]);
		expect(disabledBackupLaunch.status).toBe(1);
		expect(harness.readMeta("codex-disabled-bk")).toMatchObject({
			status: "unavailable",
			nativeSessionId: null,
			requestedProfile: "backup",
		});
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: {} }));
		const missingCliBackupLaunch = harness.runLauncher(
			[
				"launch",
				"--seat",
				"codex",
				"--profile",
				"backup",
				"--seat-name",
				"codex-missing-bk",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
			],
			{ PATH: "" },
		);
		expect(missingCliBackupLaunch.status).toBe(1);
		expect(harness.readMeta("codex-missing-bk")).toMatchObject({
			status: "unavailable",
			nativeSessionId: null,
			statusReason: "PATH 中未找到 codex 命令",
		});

		// F9: agy 单家族代际即使传 --exclude-model 也不开放 backup；[carbon, hydrogen] 传 --exclude-model neon 时选 hydrogen 不撞默认 carbon
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "custom");
		writeFileSync(
			join(harness.controlDirectoryPath, "agy.models.stdout"),
			"gemini-5-neon-xhigh\tGemini 5 Neon (XHigh)\n",
		);
		const singleFamilyExclude = harness.runLauncher(
			[
				"launch",
				"--seat",
				"agy",
				"--profile",
				"backup",
				"--exclude-model",
				"gemini-4-carbon-high",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
				"--dry-run",
			],
			{ KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" },
		);
		expect(singleFamilyExclude.status).toBe(2);

		writeFileSync(
			join(harness.controlDirectoryPath, "agy.models.stdout"),
			`${["gemini-5-carbon-high\tGemini 5 Carbon (High)", "gemini-5-hydrogen-xhigh\tGemini 5 Hydrogen (XHigh)"].join("\n")}\n`,
		);
		const twoFamilyNonOverlap = harness.runLauncher(
			[
				"launch",
				"--seat",
				"agy",
				"--profile",
				"backup",
				"--exclude-model",
				"gemini-4-neon-high",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
				"--dry-run",
			],
			{ KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" },
		);
		expect(twoFamilyNonOverlap.status).toBe(0);
		expect((JSON.parse(twoFamilyNonOverlap.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["--model", "gemini-5-hydrogen-xhigh", "--effort", "xhigh"]),
		);

		// F10 & F13: 坏结构模型缓存自动忽略重探；ANSI 彩色输出与连字符次版本（gemini-4-5-*）正确解析；seats --force-recheck-seat 绕过 TTL 缓存
		writeFileSync(
			join(harness.controlDirectoryPath, "agy.models.stdout"),
			`${["\u001b[32mgemini-4-5-neon-xhigh\u001b[0m\tGemini 4.5 Neon (XHigh)", "\u001b[36mgemini-4-5-carbon-high\u001b[0m\tGemini 4.5 Carbon (High)"].join("\n")}\n`,
		);
		const badCacheDoc = JSON.parse(readFileSync(harness.modelDiscoveryCachePath, "utf8")) as {
			schemaVersion: number;
			entries: Record<string, { expiresAtIso: string; parsed: unknown }>;
		};
		for (const key of Object.keys(badCacheDoc.entries)) {
			badCacheDoc.entries[key] = {
				expiresAtIso: "2099-01-01T00:00:00.000Z",
				parsed: { families: { broken: true }, defaultProfile: {} },
			};
		}
		writeFileSync(harness.modelDiscoveryCachePath, JSON.stringify(badCacheDoc));
		const healedSeats = JSON.parse(harness.runLauncher(["seats", "--json"]).stdout) as {
			seats: {
				seat: string;
				defaultModel: string;
				backupModel: string;
				latestGeneration: string;
				modelSource: string;
			}[];
		};
		expect(healedSeats.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			defaultModel: "gemini-4-5-neon-xhigh",
			backupModel: "gemini-4-5-carbon-high",
			latestGeneration: "4.5",
			modelSource: "dynamic",
		});

		const callsBeforeForce = readFileSync(join(harness.controlDirectoryPath, "agy.models.calls.jsonl"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean).length;
		expect(harness.runLauncher(["seats", "--force-recheck-seat", "--json"]).status).toBe(0);
		const callsAfterForce = readFileSync(join(harness.controlDirectoryPath, "agy.models.calls.jsonl"), "utf8")
			.trim()
			.split("\n")
			.filter(Boolean).length;
		expect(callsAfterForce).toBe(callsBeforeForce + 1);
	}, 60_000);

	it("复审边界回归：第三方高版本号不误杀 Codex、命名空间与 -latest 识别、Codex 缓存双向同步、agy 跨代下限防回退与 v1 缓存自刷", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		// FR1: 第三方模型 glm-7-plus / composer-2.5-fast 不误判为 Codex，不污染 Codex 6.3 当代判定；
		// 命名空间（anthropic/claude-opus-5-5）与 -latest 后缀正确识别排除 Claude 自审
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.3-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
				],
			}),
		);
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用" } }));
		const thirdPartyHighVersion = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "glm-7-plus", "--json"]).stdout,
		) as {
			seats: { seat: string; defaultIsStaleGeneration: boolean; staleConfigWarning: string | null }[];
			recommendedSeats: { seat: string; profile: string }[];
		};
		expect(thirdPartyHighVersion.seats.find((entry) => entry.seat === "codex")).toMatchObject({
			defaultIsStaleGeneration: false,
			staleConfigWarning: null,
		});
		expect(thirdPartyHighVersion.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", profile: "default" }),
			expect.objectContaining({ seat: "agy", profile: "default" }),
		]);

		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { codex: "禁用" } }));
		for (const namespacedOrLatest of [
			"anthropic/claude-opus-5-5",
			"claude-opus-5-5-latest",
			"claude-opus-5-5@20261101",
		]) {
			const res = JSON.parse(
				harness.runLauncher(["seats", "--exclude-model", namespacedOrLatest, "--json"]).stdout,
			) as { recommendedSeats: { seat: string }[] };
			expect(res.recommendedSeats.some((item) => item.seat === "claude")).toBe(false);
		}

		// FR2: Codex 显式 --model gpt-6.3-astra 失败写入模型键缓存后，默认席（model=null）同步识别为不可用；
		// 反之默认席（model=null）在旧代 gpt-6.2-astra 失败时，不误封当代 gpt-6.3-astra 升代推荐
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用", agy: "禁用" } }));
		const fr2CachePath = join(fixture.fixtureRootDirectoryPath, "fr2-cache.json");
		harness.setScenario("codex", "auth-failed");
		expect(
			harness.runLauncher(
				[
					"launch",
					"--seat",
					"codex",
					"--model",
					"gpt-6.3-astra",
					"--seat-name",
					"codex-explicit-fail",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					harness.roundDirectoryPath,
					"--prompt-file",
					harness.promptFilePath,
				],
				{ KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: fr2CachePath },
			).status,
		).toBe(1);
		const seatsAfterExplicitFail = JSON.parse(
			harness.runLauncher(["seats", "--json"], { KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: fr2CachePath }).stdout,
		) as { seats: { seat: string; availability: string }[] };
		expect(seatsAfterExplicitFail.seats.find((entry) => entry.seat === "codex")?.availability).toBe(
			"cached_unavailable",
		);
		const defaultBlockedByExplicit = harness.runLauncher(
			[
				"launch",
				"--seat",
				"codex",
				"--seat-name",
				"codex-default-after-explicit",
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				harness.roundDirectoryPath,
				"--prompt-file",
				harness.promptFilePath,
			],
			{ KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: fr2CachePath },
		);
		expect(defaultBlockedByExplicit.status).toBe(1);
		expect(harness.readMeta("codex-default-after-explicit").statusReason).toContain("命中不可用缓存");

		// 旧代 gpt-6.2-astra 默认席命中 null 缓存时，不误封当代 gpt-6.3-astra 显式升代
		const fr2StaleCachePath = join(fixture.fixtureRootDirectoryPath, "fr2-stale-cache.json");
		writeFileSync(join(harness.codexHomePath, "config.toml"), 'model = "gpt-6.2-astra"\n');
		writeFileSync(
			join(harness.codexHomePath, "models_cache.json"),
			JSON.stringify({
				models: [
					{
						slug: "gpt-6.2-astra",
						visibility: "list",
						priority: 1,
						supported_reasoning_levels: [{ effort: "high" }],
					},
					{
						slug: "gpt-6.3-astra",
						visibility: "list",
						priority: 2,
						supported_reasoning_levels: [{ effort: "xhigh" }],
					},
				],
			}),
		);
		expect(
			harness.runLauncher(
				[
					"launch",
					"--seat",
					"codex",
					"--seat-name",
					"codex-stale-default-fail",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					harness.roundDirectoryPath,
					"--prompt-file",
					harness.promptFilePath,
				],
				{ KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: fr2StaleCachePath },
			).status,
		).toBe(1);
		const staleDefaultStillUpgrades = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-4-neon-high", "--json"], {
				KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: fr2StaleCachePath,
			}).stdout,
		) as { recommendedSeats: { seat: string; model: string | null }[] };
		expect(staleDefaultStillUpgrades.recommendedSeats).toEqual([
			expect.objectContaining({ seat: "codex", model: "gpt-6.3-astra" }),
		]);

		// FR3: 主 Agent 为 gemini-5-neon-xhigh 且 agy 离线回退到 4 代基线时，绝不选出上一代 gemini-4-carbon-high
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { claude: "禁用", codex: "禁用" } }));
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "fail");
		const agyOfflineGen5 = JSON.parse(
			harness.runLauncher(["seats", "--exclude-model", "gemini-5-neon-xhigh", "--json"], {
				KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0",
			}).stdout,
		) as {
			seats: {
				seat: string;
				backupModel: string | null;
				defaultIsStaleGeneration: boolean;
				staleConfigWarning: string | null;
			}[];
			recommendedSeats: { seat: string }[];
			recommendedDegraded: boolean;
		};
		expect(agyOfflineGen5.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			backupModel: null,
			defaultIsStaleGeneration: true,
		});
		expect(agyOfflineGen5.seats.find((entry) => entry.seat === "agy")?.staleConfigWarning).toContain(
			"已拒绝回退上一代",
		);
		expect(agyOfflineGen5.recommendedSeats).toEqual([]);
		expect(agyOfflineGen5.recommendedDegraded).toBe(true);
		expect(
			harness.runLauncher(
				[
					"launch",
					"--seat",
					"agy",
					"--profile",
					"backup",
					"--exclude-model",
					"gemini-5-neon-xhigh",
					"--worktree",
					harness.worktreePath,
					"--round-dir",
					harness.roundDirectoryPath,
					"--prompt-file",
					harness.promptFilePath,
					"--dry-run",
				],
				{ KANBAN_RVF_MODEL_DISCOVERY_TTL_MS: "0" },
			).status,
		).toBe(2);

		// FR4: 禁用/缺 CLI 时仍先校验非法参数与自审，且 agy 显式 --model 准确记录对应 effort
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: { agy: "禁用", claude: "禁用" } }));
		expect(launchSeat(harness, "claude", ["--profile", "backup", "--seat-name", "claude-bad-bk"]).status).toBe(2);
		expect(
			launchSeat(harness, "agy", ["--model", "gemini-4-carbon-high", "--seat-name", "agy-disabled-explicit"]).status,
		).toBe(1);
		expect(harness.readMeta("agy-disabled-explicit")).toMatchObject({
			status: "unavailable",
			requestedModel: "gemini-4-carbon-high",
			requestedEffort: "high",
		});

		// FR5: 旧 schemaVersion=1 且缺 variants 的模型探测缓存自动失效刷新，不阻塞同家族 effort 降档
		writeFileSync(harness.preferencesPath, JSON.stringify({ disabledSeats: {} }));
		writeFileSync(join(harness.controlDirectoryPath, "agy.models.scenario"), "default");
		writeFileSync(
			harness.modelDiscoveryCachePath,
			JSON.stringify({
				schemaVersion: 1,
				entries: {
					legacy: {
						expiresAtIso: "2099-01-01T00:00:00.000Z",
						parsed: {
							families: [{ family: "neon", model: "gemini-4-neon-xhigh", effort: "xhigh" }],
							defaultProfile: { harness: "Antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" },
							backupProfile: null,
						},
					},
				},
			}),
		);
		const upgradedCacheSeats = JSON.parse(harness.runLauncher(["seats", "--json"]).stdout) as {
			seats: { seat: string; backupModel: string | null; modelSource: string }[];
		};
		expect(upgradedCacheSeats.seats.find((entry) => entry.seat === "agy")).toMatchObject({
			backupModel: "gemini-4-carbon-high",
			modelSource: "dynamic",
		});
		const refreshedCacheDoc = JSON.parse(readFileSync(harness.modelDiscoveryCachePath, "utf8")) as {
			schemaVersion: number;
		};
		expect(refreshedCacheDoc.schemaVersion).toBe(2);
	}, 60_000);

	it("快照把未提交与未跟踪改动写成不挂 ref 的提交，不动真实 index；修复快照只含快照之后的改动", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);
		const { repository } = harness;
		const head = repository.runGit(["rev-parse", "HEAD"]).stdout.trim();

		writeFileSync(join(harness.worktreePath, "source.txt"), "未提交的修改\n");
		writeFileSync(join(harness.worktreePath, "新增文件.txt"), "未跟踪的新文件\n");
		const statusBefore = repository.runGit(["status", "--porcelain"]).stdout;
		const reviewRun = snapshot(harness, harness.worktreePath, "review", "HEAD");
		expect(reviewRun.status).toBe(0);
		const review = JSON.parse(reviewRun.stdout) as {
			snapshotCommit: string;
			fromCommit: string;
			changedPaths: string[];
		};
		expect(review.fromCommit).toBe(head);
		expect(review.changedPaths).toEqual(["source.txt", "新增文件.txt"]);
		expect(repository.runGit(["status", "--porcelain"]).stdout).toBe(statusBefore);
		expect(repository.runGit(["rev-parse", `${review.snapshotCommit}^`]).stdout.trim()).toBe(head);
		expect(repository.runGit(["for-each-ref", "--contains", review.snapshotCommit]).stdout).toBe("");

		writeFileSync(join(harness.worktreePath, "新增文件.txt"), "修复改动\n");
		writeFileSync(join(harness.worktreePath, "fix-only.txt"), "修复新增\n");
		const fixRun = snapshot(harness, harness.worktreePath, "fix", review.snapshotCommit);
		expect(fixRun.status).toBe(0);
		const fix = JSON.parse(fixRun.stdout) as { changedPaths: string[]; patchFile: string };
		expect(fix.changedPaths).toEqual(["fix-only.txt", "新增文件.txt"]);
		const fixPatch = readFileSync(fix.patchFile, "utf8");
		expect(fixPatch).toContain("+修复新增");
		expect(fixPatch).not.toContain("source.txt");

		const missing = snapshot(harness, harness.worktreePath, "next", "0123456789abcdef0123456789abcdef01234567");
		expect(missing.status).toBe(2);
		expect(missing.stderr).toContain("可能已被 git 回收");
	}, 60_000);

	it("在 linked worktree 里快照使用该工作树自己的 index", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);
		const { worktreePath } = harness.repository.createLinkedWorktree({
			worktreeDirectoryName: "linked-task-worktree",
			branchName: "task/linked",
		});
		writeFileSync(join(worktreePath, "source.txt"), "linked worktree 里的修改\n");
		writeFileSync(join(worktreePath, "linked-only.txt"), "linked worktree 新增\n");
		const linkedStatusBefore = harness.repository.runGit(["status", "--porcelain"], {
			workingDirectoryPath: worktreePath,
		}).stdout;

		const run = snapshot(harness, worktreePath, "review", "HEAD");
		expect(run.stderr).toBe("");
		expect(run.status).toBe(0);
		expect((JSON.parse(run.stdout) as { changedPaths: string[] }).changedPaths).toEqual([
			"linked-only.txt",
			"source.txt",
		]);
		expect(harness.repository.runGit(["status", "--porcelain"], { workingDirectoryPath: worktreePath }).stdout).toBe(
			linkedStatusBefore,
		);
		expect(harness.repository.runGit(["status", "--porcelain"]).stdout).toBe("");
	}, 60_000);

	it("追加第二轮修复复审时要求先回答元问题并传 --recheck-justification，首轮或失败补派不阻断", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);
		const firstFixDir = join(harness.roundDirectoryPath, "fix-review");
		const secondFixDir = join(harness.roundDirectoryPath, "fix-review-2");
		const nestedFixDir = join(firstFixDir, "fix-review");
		const launchInDir = (roundDir: string, seat: string, extraArgs: string[] = []) =>
			harness.runLauncher([
				"launch",
				"--seat",
				seat,
				"--worktree",
				harness.worktreePath,
				"--round-dir",
				roundDir,
				"--prompt-file",
				harness.promptFilePath,
				...extraArgs,
			]);

		// 首轮失败时同目录改派另一席不受阻断
		harness.setScenario("agy", "denied");
		expect(launchInDir(firstFixDir, "agy").status).toBe(1);
		expect(launchInDir(firstFixDir, "codex").status).toBe(0);

		// 已有已交付 fix-review 后再起第二轮或嵌套复审 → 缺 --recheck-justification 以退出码 2 拦截并提示元问题
		const blockedSecond = launchInDir(secondFixDir, "agy", ["--dry-run"]);
		expect(blockedSecond.status).toBe(2);
		expect(blockedSecond.stderr).toContain("该复查是否值得");
		expect(blockedSecond.stderr).toContain("--recheck-justification");

		const blockedNested = launchInDir(nestedFixDir, "agy", ["--dry-run"]);
		expect(blockedNested.status).toBe(2);
		expect(blockedNested.stderr).toContain("该复查是否值得");

		// 明确给出元问题依据后放行并在 meta.json 中留痕
		harness.setScenario("agy", "ok");
		const justification = "上一轮发现 P1 锁竞态并重写 200 行并发锁实现，需定向复查新锁边界";
		const allowedSecond = launchInDir(secondFixDir, "agy", ["--recheck-justification", justification]);
		expect(allowedSecond.status).toBe(0);
		const secondMeta = JSON.parse(readFileSync(join(secondFixDir, "seats", "agy", "meta.json"), "utf8")) as {
			recheckJustification?: string;
		};
		expect(secondMeta.recheckJustification).toBe(justification);
	}, 60_000);

	it("被其他模块导入时不执行子命令，argv[1] 不是存在的文件也不报错", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const imported = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`const launcher = await import(${JSON.stringify(launcherScriptPath)}); process.stdout.write(Object.keys(launcher.SEAT_PROFILES).join(","));`,
				join(fixture.fixtureRootDirectoryPath, "not-a-file"),
			],
			{ env: fixture.createIsolatedChildProcessEnvironment(), encoding: "utf8" },
		);
		expect(imported.stderr).toBe("");
		expect(imported.status).toBe(0);
		expect(imported.stdout).toBe("codex,agy,claude");
	}, 60_000);
});
