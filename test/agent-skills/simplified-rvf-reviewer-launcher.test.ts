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
const FAKE_HARNESS_SOURCE = `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const name = basename(process.argv[1]);
const args = process.argv.slice(2);
const controlDirectory = process.env.RVF_STUB_CONTROL_DIRECTORY;
const scenarioPath = join(controlDirectory, name + ".scenario");
const scenario = existsSync(scenarioPath) ? readFileSync(scenarioPath, "utf8").trim() : "ok";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(KANBAN|CLINE_KANBAN|CLAUDE|CODEX|CURSOR|ANTIGRAVITY)/.test(key)));
appendFileSync(join(controlDirectory, name + ".calls.jsonl"), JSON.stringify({ args, cwd: process.cwd(), env }) + "\\n");
const valueAfter = (flag) => { const index = args.indexOf(flag); return index >= 0 ? args[index + 1] : null; };
const out = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
if (name === "codex") {
	const threadId = args[1] === "resume" ? args.at(-2) : "codex-thread-1";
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
	const message = scenario === "short-401" ? "未发现问题。已核对 401 Unauthorized 与 quota 处理。" : "事件流里的最后一条消息";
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
	out({ event: "init", conversation_id: conversationId, init: { model: valueAfter("--model") } });
	if (scenario === "denied-partial" || scenario === "denied-quota") {
		const commandLine = scenario === "denied-quota" ? "sed -n 1,5p quota-notes.md" : "sed -n 1,5p source.txt";
		out({ event: "step_update", step_update: { conversation_id: conversationId, state: "ERROR", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: commandLine }, error: { type: "TOOL_ERROR", message: "permission check failed: user denied permission to run command" } } } });
	}
	const response = scenario === "ok" ? "Antigravity 报告" : scenario === "denied-partial" ? "我先看一下 diff。" : "";
	const denied = scenario === "denied" || scenario === "denied-partial" || scenario === "denied-quota" ? { denied_actions: [{ action: "command", display_name: "Bash" }] } : {};
	const status = scenario === "object-error" ? { status: "ERROR", error: { code: 5, message: "boom" } } : { status: "SUCCESS" };
	const usage = resumed ? { input_tokens: 5000, cache_read_tokens: 4000, output_tokens: 300 } : { input_tokens: 2000, cache_read_tokens: 1500, output_tokens: 70 };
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
		result: quota ? "You've hit your weekly limit · resets 8pm (America/Los_Angeles)" : "Claude 报告",
		session_id: sessionId,
		total_cost_usd: quota ? 0 : 1.25,
		usage: { input_tokens: 10, cache_creation_input_tokens: 90, cache_read_input_tokens: 900, output_tokens: 40 },
		modelUsage: quota ? {} : { [requestedModel]: { costUSD: 1.25 } },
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
	runLauncher(args: string[]): { status: number | null; stdout: string; stderr: string };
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
	const environment = fixture.createIsolatedChildProcessEnvironment({
		...inheritedIdentity,
		PATH: `${binDirectoryPath}${delimiter}${process.env.PATH ?? ""}`,
		RVF_STUB_CONTROL_DIRECTORY: controlDirectoryPath,
		CODEX_HOME: codexHomePath,
		KANBAN_RVF_REVIEWER_PREFERENCES_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-preferences.json"),
		KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-cache.json"),
		[KEPT_RUNTIME_CLI_PATH_VARIABLE]: "/opt/kanban/bound-cli",
		CLAUDE_CODE_OAUTH_TOKEN: "login-token-kept",
		KANBAN_ALLOW_FULL_TEST_SUITE: "1",
	});

	return {
		repository,
		worktreePath: repository.repositoryPath,
		roundDirectoryPath,
		promptFilePath,
		runLauncher(args) {
			const completed = spawnSync(process.execPath, [launcherScriptPath, ...args], {
				env: environment,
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

	it("支持 --profile backup 异构补位与 --model/--effort 覆盖，resume 保留实配模型且 seats 输出各席状态", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		onTestFinished(() => fixture.cleanup());
		const harness = createLauncherHarness(fixture);

		// 1. Codex backup profile 中断后续接，launcher 与 resume 都保持 gpt-6.2-astra · high
		harness.setScenario("codex", "empty");
		const backupLaunch = launchSeat(harness, "codex", ["--profile", "backup", "--seat-name", "codex-astra"]);
		expect(backupLaunch.status).toBe(1);
		const [firstBackupCall] = harness.readCalls("codex");
		expect(firstBackupCall?.args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.2-astra", 'model_reasoning_effort="high"']),
		);
		expect(harness.readMeta("codex-astra")).toMatchObject({
			requestedProfile: "backup",
			requestedModel: "gpt-6.2-astra",
			requestedEffort: "high",
			observedModels: ["gpt-6.2-astra (high)"],
			status: "interrupted",
		});

		const seatDir = join(harness.roundDirectoryPath, "seats", "codex-astra");
		const resumeDryRun = harness.runLauncher(["resume", "--seat-dir", seatDir, "--dry-run"]);
		expect(resumeDryRun.status).toBe(0);
		expect((JSON.parse(resumeDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.2-astra", 'model_reasoning_effort="high"']),
		);

		harness.setScenario("codex", "ok");
		const backupResume = harness.runLauncher(["resume", "--seat-dir", seatDir]);
		expect(backupResume.status).toBe(0);
		const secondBackupCall = harness.readCalls("codex").at(-1);
		expect(secondBackupCall?.args).toEqual(
			expect.arrayContaining(["exec", "resume", "-m", "gpt-6.2-astra", 'model_reasoning_effort="high"']),
		);
		expect(harness.readMeta("codex-astra")).toMatchObject({
			status: "delivered",
			requestedModel: "gpt-6.2-astra",
			requestedEffort: "high",
			observedModels: ["gpt-6.2-astra (high)"],
		});

		// 2. 显式 --model / --effort 覆盖（含 agy 模型尾缀自动对齐 effort）与非法 profile 校验
		const agyOverrideDryRun = launchSeat(harness, "agy", ["--model", "gemini-4-neon-high", "--dry-run"]);
		expect(agyOverrideDryRun.status).toBe(0);
		expect((JSON.parse(agyOverrideDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["--model", "gemini-4-neon-high", "--effort", "high"]),
		);

		const codexOverrideDryRun = launchSeat(harness, "codex", [
			"--model",
			"gpt-6.2-astra",
			"--effort",
			"medium",
			"--dry-run",
		]);
		expect(codexOverrideDryRun.status).toBe(0);
		expect((JSON.parse(codexOverrideDryRun.stdout) as { args: string[] }).args).toEqual(
			expect.arrayContaining(["-m", "gpt-6.2-astra", 'model_reasoning_effort="medium"']),
		);

		const unsupportedBackup = launchSeat(harness, "agy", ["--profile", "backup", "--dry-run"]);
		expect(unsupportedBackup.status).toBe(2);
		expect(unsupportedBackup.stderr).toContain("agy 席未定义 backup profile");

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

		// 3. seats 只读查询输出默认与补位配置（含 PATH 缺 CLI 时的 missing_cli 判定）
		const seatsJsonRun = harness.runLauncher(["seats", "--json"]);
		expect(seatsJsonRun.status).toBe(0);
		const seatsReport = JSON.parse(seatsJsonRun.stdout) as {
			seats: {
				seat: string;
				defaultModel: string;
				backupModel: string | null;
				backupEffort: string | null;
				availability: string;
				backupAvailability: string | null;
			}[];
		};
		expect(seatsReport.seats).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					seat: "codex",
					defaultModel: null,
					backupModel: "gpt-6.2-astra",
					backupEffort: "high",
					availability: "available",
					backupAvailability: "available",
				}),
				expect.objectContaining({
					seat: "agy",
					backupModel: null,
					availability: "available",
					backupAvailability: null,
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
		expect(seatsMarkdownRun.stdout).toContain("gpt-6.2-astra · high");
		expect(seatsMarkdownRun.stdout).toContain("当前可用提供方：codex、agy、claude（3 家）。");

		const emptyPathEnv = fixture.createIsolatedChildProcessEnvironment({
			PATH: "",
			KANBAN_RVF_REVIEWER_PREFERENCES_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-preferences.json"),
			KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH: join(fixture.fixtureRootDirectoryPath, "unused-rvf-cache.json"),
		});
		const missingCliSeats = spawnSync(process.execPath, [launcherScriptPath, "seats", "--json"], {
			env: emptyPathEnv,
			encoding: "utf8",
		});
		expect(missingCliSeats.status).toBe(0);
		const parsedMissingCli = JSON.parse(missingCliSeats.stdout) as {
			seats: { seat: string; availability: string; backupAvailability: string | null; reason: string | null }[];
		};
		expect(parsedMissingCli.seats.every((entry) => entry.availability === "missing_cli")).toBe(true);
		expect(parsedMissingCli.seats.find((entry) => entry.seat === "codex")?.backupAvailability).toBe("missing_cli");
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
