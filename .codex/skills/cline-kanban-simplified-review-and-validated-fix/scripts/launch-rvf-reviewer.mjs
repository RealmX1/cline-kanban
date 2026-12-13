#!/usr/bin/env node
// 简化 RVF 的审核快照与审核席位启动器，由 skill `cline-kanban-simplified-review-and-validated-fix` 调用。
// 三家 harness 的启动参数、会话身份、续接、报告提取和席位表都在这里，每轮不用再临时写脚本。
//
//   snapshot --worktree <dir> --round-dir <dir> --label <review|fix|…> --from <commit>
//   launch   --seat <codex|agy|claude> --worktree <dir> --round-dir <dir> --prompt-file <file>
//            [--seat-name <name>] [--profile <default|backup>] [--model <model>] [--effort <effort>]
//            [--claude-permission-mode <mode>] [--recheck-justification <text>] [--force-recheck-seat] [--dry-run]
//   resume   --seat-dir <dir> [--message-file <file>] [--dry-run]
//   summary  --round-dir <dir> [--min-delivered <n>] [--json]
//   seats    [--json]
//
// launch 和 resume 前台等待审核者自然结束，不设执行时限。主 agent 把各席放到后台并行运行，并等待完成通知。

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants as fsConstants,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const META_SCHEMA_VERSION = 1;
const SEAT_AVAILABILITY_CACHE_SCHEMA_VERSION = 1;
const DEFAULT_SEAT_UNAVAILABLE_TTL_MS = 30 * 60 * 1000;
const SEAT_AVAILABILITY_CACHE_PATH_ENV_VAR = "KANBAN_RVF_SEAT_AVAILABILITY_CACHE_PATH";
const SEAT_UNAVAILABLE_TTL_MS_ENV_VAR = "KANBAN_RVF_SEAT_UNAVAILABLE_TTL_MS";
const REVIEWER_PREFERENCES_PATH_ENV_VAR = "KANBAN_RVF_REVIEWER_PREFERENCES_PATH";
const SEAT_AVAILABILITY_LOCK_STALE_MS = 5_000;
const SEAT_PROFILE_ENVIRONMENT_KEYS = {
	claude: [
		"HOME",
		"CLAUDE_CONFIG_DIR",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
	],
	codex: ["HOME", "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
	agy: ["HOME", "GOOGLE_API_KEY", "GEMINI_API_KEY", "XDG_CONFIG_HOME"],
};

export const SEAT_PROFILES = {
	codex: { harness: "Codex", model: null, effort: null },
	agy: { harness: "Antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" },
	claude: { harness: "Claude Code", model: "claude-opus-5-5", effort: "high" },
};

// 可用提供方不足、不得不由同提供方补位时使用的异构模型配置。
export const BACKUP_SEAT_PROFILES = {
	codex: { harness: "Codex", model: "gpt-6.2-astra", effort: "high" },
};

function parseCodexCliSemver(versionStdout) {
	const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(versionStdout ?? "");
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemverTuples(left, right) {
	for (let index = 0; index < 3; index += 1) {
		const diff = (left[index] ?? 0) - (right[index] ?? 0);
		if (diff !== 0) return diff;
	}
	return 0;
}

function readExecutableSemver(executablePath, environment) {
	try {
		const result = spawnSync(executablePath, ["--version"], {
			env: environment,
			encoding: "utf8",
			timeout: 3_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) return null;
		return parseCodexCliSemver(`${result.stdout}\n${result.stderr}`);
	} catch {
		return null;
	}
}

function findCommandOnPath(command, environment) {
	const pathValue = environment?.PATH ?? "";
	if (!pathValue) return null;
	for (const directory of pathValue.split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, command);
		try {
			const stats = statSync(candidate);
			if (!stats.isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return candidate;
		} catch {
			// 继续检查后续 PATH 目录。
		}
	}
	return null;
}

/**
 * 优先选用规范用户目录下版本严格高于 PATH standalone 的受管 Codex（~/.codex/packages/app-server-daemon/current/bin/codex），
 * 避免旧 standalone CLI 不支持默认模型（如 gpt-6.3-astra）。
 */
export function resolvePreferredCodexCommand(environment) {
	const home = environment?.HOME?.trim() || homedir();
	const daemonRoot = join(resolve(home), ".codex", "packages", "app-server-daemon");
	const daemonCandidate = join(daemonRoot, "current", "bin", "codex");
	let daemonExecutable = null;
	try {
		if (existsSync(daemonCandidate)) {
			const resolvedRoot = realpathSync(daemonRoot);
			const resolvedCandidate = realpathSync(daemonCandidate);
			if (
				(resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}/`)) &&
				statSync(resolvedCandidate).isFile()
			) {
				accessSync(resolvedCandidate, fsConstants.X_OK);
				daemonExecutable = resolvedCandidate;
			}
		}
	} catch {
		daemonExecutable = null;
	}

	const pathCodex = findCommandOnPath("codex", environment);
	if (!daemonExecutable) return pathCodex ? "codex" : null;
	if (!pathCodex) return daemonExecutable;

	const daemonVersion = readExecutableSemver(daemonExecutable, environment);
	const pathVersion = readExecutableSemver(pathCodex, environment);
	if (daemonVersion && (!pathVersion || compareSemverTuples(daemonVersion, pathVersion) > 0)) {
		return daemonExecutable;
	}
	return "codex";
}

const ANTIGRAVITY_MODEL_EFFORT_SUFFIX_PATTERN = /-(none|low|medium|high|xhigh|max)$/;

export function resolveSeatProfileSelection(seat, { profile = "default", model, effort } = {}) {
	if (!Object.hasOwn(SEAT_PROFILES, seat)) throw new Error(`--seat 只能是 ${Object.keys(SEAT_PROFILES).join("、")}`);
	if (profile !== "default" && profile !== "backup") throw new Error("--profile 只能是 default、backup");
	const base =
		profile === "backup" ? (Object.hasOwn(BACKUP_SEAT_PROFILES, seat) ? BACKUP_SEAT_PROFILES[seat] : null) : SEAT_PROFILES[seat];
	if (!base) throw new Error(`${seat} 席未定义 backup profile`);
	const trimmedModel = model === undefined ? undefined : model.trim();
	if (trimmedModel !== undefined && trimmedModel.length === 0) throw new Error("--model 不能为空");
	const trimmedEffort = effort === undefined ? undefined : effort.trim();
	if (trimmedEffort !== undefined && trimmedEffort.length === 0) throw new Error("--effort 不能为空");
	const resolvedModel = trimmedModel ?? base.model;
	let resolvedEffort = trimmedEffort;
	if (seat === "agy") {
		const modelEffortSuffix = ANTIGRAVITY_MODEL_EFFORT_SUFFIX_PATTERN.exec(resolvedModel)?.[1];
		if (resolvedEffort !== undefined && modelEffortSuffix && resolvedEffort !== modelEffortSuffix) {
			throw new Error(
				`agy 模型 ${resolvedModel} 已含 effort=${modelEffortSuffix}，与 --effort ${resolvedEffort} 冲突；请调整 --model 或省略 --effort`,
			);
		}
		if (resolvedEffort === undefined) resolvedEffort = modelEffortSuffix ?? base.effort;
	} else if (resolvedEffort === undefined) {
		resolvedEffort = base.effort;
	}
	return { harness: base.harness, profile, model: resolvedModel, effort: resolvedEffort };
}

// Codex 默认只加载 AGENTS.md 的前 32 KiB，本仓库的 AGENTS.md 超出这个预算。
const CODEX_PROJECT_DOC_MAX_BYTES = 65536;

// Antigravity 的无头模式不能弹出授权，未放行的读文件或命令会被自动拒绝，回合随即以空回复结束。
// 首发就带上会话级许可，审核者才能读源码、看 diff。命令规则按词前缀匹配（`command(git diff)` 放行
// `git diff --stat HEAD`），`&&` 与管道里每一段都放行时整条命令可以运行。
// 这份清单只表达只读意图，不是强制边界：`git diff/log/show --output=<file>` 仍能写文件，permissions.deny 与
// --sandbox 都实测无效。会执行任意程序或会挂起的命令（rg --pre、git grep -O、tail -f、sed、find）不放，
// 也不放测试命令：它会执行候选工作树里的代码，超出只读审核的范围。
const ANTIGRAVITY_READ_ONLY_TOOLS = [
	"read_file",
	"list_dir",
	"grep_search",
	"find_by_name",
	"view_file",
	"view_file_outline",
	"codebase_search",
];
export const ANTIGRAVITY_ALLOWED_COMMANDS = [
	"git status",
	"git diff",
	"git log",
	"git show",
	"git rev-parse",
	"git merge-base",
	"git ls-files",
	"git blame",
	"grep",
	"cat",
	"head",
	"wc",
	"ls",
	"echo",
	"pwd",
	"sort",
	"uniq",
];

// 运行环境限制附在 codex 席的 prompt 与续接消息末尾，避免审核者在 workspace-write 沙箱内尝试启动真实浏览器
// （macOS Seatbelt 会阻断 LaunchServices / MachPortRendezvousServer，导致 Chrome/Playwright 崩溃弹窗并浪费轮次）。它不涉及审核内容。
const CODEX_ENVIRONMENT_NOTE =
	"（运行环境说明：当前会话运行在 Codex workspace-write 沙箱内，默认禁止监听本地端口，且 macOS Seatbelt 会阻断 Chrome / Playwright / WebKit / chrome-headless-shell 所需的 Mach 与 LaunchServices 注册；尝试启动真实浏览器会在启动或退出阶段崩溃（即便加 --single-process 绕过部分启动失败，退出仍会触发 SIGTRAP），并可能触发宿主机「意外退出」弹窗。请勿在审核过程中启动任何真实浏览器，包括 `npm --prefix web-ui run e2e`、`playwright test`、`chromium.launch` / `webkit.launch` 及会拉起真实浏览器的根 `test/integration/` 用例；前端与界面核验请使用静态代码检查、typecheck 及 jsdom 单测（如单文件 `npm run web:test -- <路径>`），确需真实浏览器验证的项请写入报告的「未检查部分」交由沙箱外主 agent 执行。）";

// 运行环境限制附在 agy 席的 prompt 与续接消息末尾，免得模型用了未放行的命令后整席中断。它不涉及审核内容。
const ANTIGRAVITY_ENVIRONMENT_NOTE = `（运行环境说明：这是无头会话，不能弹出授权。读文件、列目录、搜索可以直接用工具；命令只放行 ${ANTIGRAVITY_ALLOWED_COMMANDS.join("、")}，可以用 && 或管道组合。其他命令会被自动拒绝并直接结束本次运行；查看文件片段请用读文件工具。）`;

// 只清理会话身份类变量，避免审核者冒用主 agent 的任务、会话或项目身份。清单与仓库的两份真源对齐，
// 测试逐项校验：src/terminal/kanban-task-agent-session-work-unit-identity-environment.ts 的擦除清单、
// src/core/kanban-cli-invocation-environment-actor-claims.ts 的 CLI 行动者声明清单。
// 例外是 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH：3b762 清掉它之后，两席都把 CLI 找不到误报成缺陷。
// 运行时定位（KANBAN_RUNTIME_HOST/PORT）与登录、provider 配置（如 CLAUDE_CODE_OAUTH_TOKEN）也保留。
const REMOVED_ENVIRONMENT_KEYS = new Set([
	"KANBAN_TASK_ID",
	"KANBAN_TASK_CONVERSATION_SESSION_ID",
	"KANBAN_TASK_SCRATCH_DIR",
	"KANBAN_ATTEMPT_ID",
	"KANBAN_PROJECT_PATH",
	"CLINE_KANBAN_TASK_ID",
	"CLINE_KANBAN_ATTEMPT_ID",
	"CLINE_KANBAN_PROJECT_PATH",
	"KANBAN_VISUALIZATION_PUBLISH_COMMAND_JSON",
	"KANBAN_ALLOW_FULL_TEST_SUITE",
	"CLAUDECODE",
	"CLAUDE_PID",
	"CLAUDE_EFFORT",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_EXECPATH",
	"CLAUDE_CODE_TASK_LIST_ID",
	"CODEX_THREAD_ID",
	"CODEX_TOOL_CALL_ID",
	"CODEX_SANDBOX",
	"CODEX_SANDBOX_NETWORK_DISABLED",
	"CURSOR_CONVERSATION_ID",
	"ANTIGRAVITY_CONVERSATION_ID",
	"ANTIGRAVITY_TRAJECTORY_ID",
	"ANTIGRAVITY_SOURCE_METADATA",
	"TMUX",
	"TMUX_PANE",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_COMMON_DIR",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_PREFIX",
]);
const REMOVED_ENVIRONMENT_KEY_PREFIXES = [
	"KANBAN_HOOK_",
	"KANBAN_AGENT_SESSION_PTY_HOST_",
	"CLAUDE_CODE_SESSION_",
	"CLAUDE_CODE_CHILD_",
	"CLAUDE_CODE_MESSAGING_",
];

// 额度、登录、认证导致的失败记为 unavailable。只在没有正常交付时，对 CLI 自己报的错误与 stderr 判断；
// 报告正文、被拒命令之类的中断说明里出现这些词都不算。
const UNAVAILABLE_PATTERN =
	/hit your (?:\w+ )?limit|usage limit|rate limit|quota|RESOURCE_EXHAUSTED|out of (?:extra )?usage|credit balance|not logged in|please (?:log ?in|run [^\n]*login)|invalid api key|unauthori[sz]ed|\b401\b/i;

// Claude 的 --permission-mode 合法值，以及 Kanban 任务权限档到它的映射。
// 无头模式不能逐项询问，「每次询问」只能收紧为 dontAsk（未预先放行的一律拒绝），不放宽。
const CLAUDE_PERMISSION_MODES = new Set(["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]);
const KANBAN_TO_CLAUDE_PERMISSION_MODE = {
	bypass_all_permission_prompts: "bypassPermissions",
	auto_approve_file_edits_only: "acceptEdits",
	ask_for_every_tool_use: "dontAsk",
};

export function resolveClaudePermissionMode(value) {
	const mode = KANBAN_TO_CLAUDE_PERMISSION_MODE[value] ?? value;
	if (!CLAUDE_PERMISSION_MODES.has(mode)) {
		throw new Error(
			`--claude-permission-mode 只能是 ${[...Object.keys(KANBAN_TO_CLAUDE_PERMISSION_MODE), ...CLAUDE_PERMISSION_MODES].join("、")}`,
		);
	}
	return mode;
}

export function buildReviewerEnvironment(parentEnvironment) {
	const environment = {};
	const removedKeys = [];
	for (const [key, value] of Object.entries(parentEnvironment)) {
		if (value === undefined) continue;
		if (REMOVED_ENVIRONMENT_KEYS.has(key) || REMOVED_ENVIRONMENT_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
			removedKeys.push(key);
			continue;
		}
		environment[key] = value;
	}
	// 显式标记审核席会话：宿主机测试护栏据此硬拦截无文件过滤的全量重型测试，仅放行局部/单文件测试。
	environment.KANBAN_RVF_REVIEWER_SESSION = "1";
	return { environment, removedKeys: removedKeys.sort() };
}

export function buildAntigravitySessionSettings(userSettingsText, worktreePath) {
	let trustedWorkspaces = [];
	try {
		const parsed = JSON.parse(userSettingsText ?? "");
		if (Array.isArray(parsed?.trustedWorkspaces)) {
			trustedWorkspaces = parsed.trustedWorkspaces.filter((entry) => typeof entry === "string");
		}
	} catch {
		// 用户设置缺失或无法解析时，只信任本次的工作树。
	}
	return {
		trustedWorkspaces: [...new Set([...trustedWorkspaces, worktreePath])],
		permissions: {
			allow: [
				...ANTIGRAVITY_READ_ONLY_TOOLS.flatMap((tool) => [tool, `${tool}(*)`, `${tool}(**)`]),
				...ANTIGRAVITY_ALLOWED_COMMANDS.map((command) => `command(${command})`),
			],
		},
	};
}

// 正文以 - 开头时会被下游 CLI 当成选项，前置一个换行。
function asPositionalText(text) {
	return text.startsWith("-") ? `\n${text}` : text;
}

export function buildSeatInvocation({
	seat,
	kind,
	worktreePath,
	text,
	sessionId,
	lastMessagePath,
	agySettingsPath,
	claudePermissionMode,
	model,
	effort,
	codexCommand,
}) {
	if (!Object.hasOwn(SEAT_PROFILES, seat)) throw new Error(`未知席位：${seat}`);
	const profile = SEAT_PROFILES[seat];
	const resolvedModel = model === undefined ? profile.model : model;
	const resolvedEffort = effort === undefined ? profile.effort : effort;
	const body = asPositionalText(text);
	if (seat === "codex") {
		const shared = [
			...(resolvedModel ? ["-m", resolvedModel] : []),
			...(resolvedEffort ? ["-c", `model_reasoning_effort="${resolvedEffort}"`] : []),
			"-c",
			`project_doc_max_bytes=${CODEX_PROJECT_DOC_MAX_BYTES}`,
			"--json",
			"-o",
			lastMessagePath,
		];
		const promptWithNote = `${body}\n\n${CODEX_ENVIRONMENT_NOTE}`;
		const command = codexCommand || "codex";
		return kind === "launch"
			? { command, args: ["exec", ...shared, "-s", "workspace-write", "-C", worktreePath, promptWithNote] }
			: {
					command,
					args: ["exec", "resume", ...shared, "-c", 'sandbox_mode="workspace-write"', sessionId, promptWithNote],
				};
	}
	if (seat === "agy") {
		const shared = [
			"--model",
			resolvedModel,
			"--effort",
			resolvedEffort,
			"--mode",
			"plan",
			"--settings",
			agySettingsPath,
		];
		const session = kind === "launch" ? [] : ["--conversation", sessionId];
		return {
			command: "agy",
			args: [...session, ...shared, "--output-format", "stream-json", "-p", `${body}\n\n${ANTIGRAVITY_ENVIRONMENT_NOTE}`],
		};
	}
	if (seat === "claude") {
		const session = kind === "launch" ? ["--session-id", sessionId] : ["--resume", sessionId];
		return {
			command: "claude",
			args: [
				"-p",
				...session,
				"--model",
				resolvedModel,
				"--effort",
				resolvedEffort,
				"--permission-mode",
				claudePermissionMode,
				"--output-format",
				"json",
				body,
			],
		};
	}
	throw new Error(`未知席位：${seat}`);
}

function parseJsonLines(text) {
	const events = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			events.push(JSON.parse(line));
		} catch {
			// 非 JSON 行（例如 CLI 的提示文字）不参与解析，原文仍保留在 stdout 文件里。
		}
	}
	return events;
}

function toText(value) {
	if (value === null || value === undefined) return "";
	return typeof value === "string" ? value : JSON.stringify(value);
}

// 返回 { sessionId, observedModels, reportText, completed, cliError, interruption, warnings, usage, costUsd }，未知项为 null。
// completed 表示看到了回合完成事件；没有它就不算交付。cliError 是 CLI 自己报的错误，interruption 是其他让本次运行
// 不能算交付的原因（例如 agy 权限被拒），两者分开，免得被拒命令的文字被当成额度或认证证据。
export function parseSeatOutput(seat, stdoutText, lastMessageText) {
	const result = {
		sessionId: null,
		observedModels: null,
		reportText: "",
		completed: false,
		cliError: null,
		interruption: null,
		warnings: [],
		usage: null,
		costUsd: null,
	};
	if (seat === "codex") {
		let lastAgentMessage = "";
		for (const event of parseJsonLines(stdoutText)) {
			if (event.type === "thread.started") result.sessionId = event.thread_id ?? null;
			if (event.type === "item.completed" && event.item?.type === "agent_message") lastAgentMessage = toText(event.item.text);
			if (event.type === "turn.completed") {
				result.completed = true;
				if (event.usage) {
					result.usage = {
						inputTokens: event.usage.input_tokens ?? null,
						cachedInputTokens: event.usage.cached_input_tokens ?? null,
						outputTokens: event.usage.output_tokens ?? null,
					};
				}
			}
			// 顶层 error（例如流式重连）可能随后恢复，只记为警告；回合失败才算错误。
			// item.completed 里 type 为 error 的条目也是警告（例如 AGENTS.md 超出预算）。
			if (event.type === "error") result.warnings.push(toText(event.message) || "error");
			if (event.type === "turn.failed") result.cliError = toText(event.error?.message) || "turn.failed";
		}
		result.reportText = lastMessageText?.trim() ? lastMessageText : lastAgentMessage;
		return result;
	}
	if (seat === "agy") {
		const deniedCommands = [];
		for (const event of parseJsonLines(stdoutText)) {
			if (event.event === "init") {
				result.sessionId = event.conversation_id || result.sessionId;
				if (event.init?.model) result.observedModels = [toText(event.init.model)];
			}
			const step = event.event === "step_update" ? event.step_update : null;
			if (step?.state === "ERROR" && /permission|denied/i.test(toText(step.tool_info?.error?.message))) {
				deniedCommands.push(toText(step.tool_info?.parameters?.CommandLine) || toText(step.tool_name));
			}
			if (event.event === "result" && event.result) {
				const final = event.result;
				result.completed = true;
				result.sessionId = final.conversation_id || result.sessionId;
				result.reportText = toText(final.response);
				if (final.status !== "SUCCESS") result.cliError = toText(final.error) || toText(final.status) || "ERROR";
				// 权限被自动拒绝时回合直接结束，status 仍是 SUCCESS；已有的回复只是半段，不算交付。
				const denied = Array.isArray(final.denied_actions) ? final.denied_actions : [];
				if (denied.length > 0) {
					const actions = denied.map((entry) => toText(entry?.action) || "unknown").join("、");
					const commands = deniedCommands.length > 0 ? `；被拒命令：${deniedCommands.join("；")}` : "";
					result.interruption = `无头模式自动拒绝了权限：${actions}${commands}`;
				}
				// 续接时 result.usage 累计了同一会话的前序调用；input_tokens 不含缓存读取。
				if (final.usage) {
					const input = final.usage.input_tokens;
					const cached = final.usage.cache_read_tokens;
					result.usage = {
						inputTokens: typeof input === "number" && typeof cached === "number" ? input + cached : null,
						cachedInputTokens: cached ?? null,
						outputTokens: final.usage.output_tokens ?? null,
					};
				}
			}
		}
		return result;
	}
	if (seat === "claude") {
		let events = parseJsonLines(stdoutText);
		if (!events.some((event) => event?.type === "result")) {
			// 加了 --verbose 等选项时，JSON 可能跨行，或是消息数组。
			try {
				const whole = JSON.parse(stdoutText);
				events = Array.isArray(whole) ? whole : [whole];
			} catch {
				// 保持按行解析的结果。
			}
		}
		const final = events.findLast((event) => event?.type === "result");
		if (!final) return result;
		result.completed = true;
		result.sessionId = final.session_id ?? null;
		result.reportText = toText(final.result);
		if (final.is_error === true || (final.subtype && final.subtype !== "success")) {
			result.cliError = result.reportText || toText(final.subtype) || "is_error";
		}
		const models = Object.entries(final.modelUsage ?? {})
			.sort(([, left], [, right]) => (right?.costUSD ?? 0) - (left?.costUSD ?? 0))
			.map(([model]) => model);
		if (models.length > 0) result.observedModels = models;
		if (final.usage) {
			const fresh = final.usage.input_tokens ?? 0;
			const created = final.usage.cache_creation_input_tokens ?? 0;
			const read = final.usage.cache_read_input_tokens ?? 0;
			result.usage = { inputTokens: fresh + created + read, cachedInputTokens: read, outputTokens: final.usage.output_tokens ?? null };
		}
		result.costUsd = typeof final.total_cost_usd === "number" ? final.total_cost_usd : null;
		return result;
	}
	throw new Error(`未知席位：${seat}`);
}

// 交付要求：退出码为零、看到回合完成事件、没有 CLI 错误、报告非空。退出为零但没有报告，按交付中断处理。
export function classifySeatOutcome({ exitCode, signal, spawnError, parsed, stderrText }) {
	const report = parsed.reportText.trim();
	if (exitCode === 0 && parsed.completed && !parsed.cliError && !parsed.interruption && report.length > 0) {
		return { status: "delivered", reason: null };
	}
	const stderrTail = (stderrText ?? "").slice(-2000);
	const evidence = [parsed.cliError, stderrTail].filter(Boolean).join("\n");
	if (UNAVAILABLE_PATTERN.test(evidence)) return { status: "unavailable", reason: evidence.trim().slice(0, 300) };
	if (spawnError) return { status: "interrupted", reason: `启动失败：${spawnError}` };
	if (signal) return { status: "interrupted", reason: `被信号 ${signal} 终止` };
	if (parsed.cliError) return { status: "interrupted", reason: parsed.cliError.slice(0, 500) };
	if (parsed.interruption) return { status: "interrupted", reason: parsed.interruption.slice(0, 500) };
	if (exitCode !== 0) return { status: "interrupted", reason: `退出码 ${exitCode}；${stderrTail.trim().slice(-300)}` };
	if (!parsed.completed) {
		const warnings = parsed.warnings.length > 0 ? `；警告：${parsed.warnings.join("；").slice(0, 300)}` : "";
		return { status: "interrupted", reason: `没有看到回合完成事件${warnings}` };
	}
	return { status: "interrupted", reason: "退出为零但没有报告" };
}

function runGit(worktreePath, args, environment, { allowFailure = false, encoding = "utf8" } = {}) {
	const completed = spawnSync("git", ["--no-optional-locks", "-c", "core.quotePath=false", "-C", worktreePath, ...args], {
		env: environment,
		encoding: encoding === "buffer" ? undefined : encoding,
		maxBuffer: 1 << 30,
	});
	if (completed.status !== 0 && !allowFailure) {
		throw new Error(`git ${args.join(" ")} 失败：${String(completed.stderr ?? completed.error ?? "").trim()}`);
	}
	return completed.stdout;
}

const PLAIN_DIFF_OPTIONS = ["--no-ext-diff", "--no-color"];

// 工作树指纹：HEAD、状态、暂存区与工作区相对 HEAD 的完整 diff、未跟踪文件内容。审核前后不同，说明运行期间
// 有人改了工作树。--full-index 避免共享对象库增长导致缩写 OID 变长而误报。不覆盖 ignored 路径与工作树外的写入。
export function computeWorktreeFingerprint(worktreePath, environment) {
	const hash = createHash("sha256");
	const diffOptions = ["--binary", "--full-index", ...PLAIN_DIFF_OPTIONS];
	hash.update(runGit(worktreePath, ["rev-parse", "HEAD"], environment));
	const status = runGit(worktreePath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], environment);
	hash.update(status);
	hash.update(runGit(worktreePath, ["diff", "--cached", ...diffOptions], environment, { encoding: "buffer" }));
	hash.update(runGit(worktreePath, ["diff", "HEAD", ...diffOptions], environment, { encoding: "buffer" }));
	for (const entry of status.split("\0")) {
		if (!entry.startsWith("?? ")) continue;
		const path = join(worktreePath, entry.slice(3));
		hash.update(entry);
		try {
			const stats = lstatSync(path);
			if (stats.isSymbolicLink()) hash.update(`symlink:${readlinkSync(path)}`);
			else if (stats.isFile()) hash.update(readFileSync(path));
			else hash.update("<not-a-file>");
		} catch {
			hash.update("<unreadable>");
		}
	}
	return hash.digest("hex");
}

// 把当前工作状态（含未提交与未跟踪改动）写成一个不挂任何 ref 的提交，不动真实 index 和工作树。
function createWorkingStateCommit(worktreePath, scratchDirectoryPath, environment, message) {
	const head = runGit(worktreePath, ["rev-parse", "HEAD"], environment).trim();
	const realIndexPath = resolve(worktreePath, runGit(worktreePath, ["rev-parse", "--git-path", "index"], environment).trim());
	const temporaryIndexPath = join(scratchDirectoryPath, `.snapshot-index-${process.pid}-${Date.now()}`);
	if (existsSync(realIndexPath)) {
		copyFileSync(realIndexPath, temporaryIndexPath);
		// 保留原 index 的时间戳：新的 mtime 会让与旧 index 同秒修改、大小不变的文件被当成干净而漏收。
		const { atime, mtime } = statSync(realIndexPath);
		utimesSync(temporaryIndexPath, atime, mtime);
	}
	const snapshotEnvironment = {
		...environment,
		GIT_INDEX_FILE: temporaryIndexPath,
		GIT_AUTHOR_NAME: "rvf-snapshot",
		GIT_AUTHOR_EMAIL: "rvf-snapshot@localhost",
		GIT_COMMITTER_NAME: "rvf-snapshot",
		GIT_COMMITTER_EMAIL: "rvf-snapshot@localhost",
	};
	try {
		if (!existsSync(temporaryIndexPath)) runGit(worktreePath, ["read-tree", "HEAD"], snapshotEnvironment);
		runGit(worktreePath, ["add", "-A"], snapshotEnvironment);
		const tree = runGit(worktreePath, ["write-tree"], snapshotEnvironment).trim();
		const commit = runGit(worktreePath, ["commit-tree", tree, "-p", head, "-m", message], snapshotEnvironment).trim();
		return { head, commit };
	} finally {
		rmSync(temporaryIndexPath, { force: true });
		rmSync(`${temporaryIndexPath}.lock`, { force: true });
	}
}

function runSnapshot(options) {
	const worktreePath = realpathSync(resolve(requireOption(options, "worktree")));
	const roundDirectoryPath = resolve(requireOption(options, "round-dir"));
	const label = requireOption(options, "label");
	const from = requireOption(options, "from");
	if (!/^[a-z0-9-]+$/.test(label)) throw new Error("--label 只能用小写字母、数字和连字符");
	const { environment } = buildReviewerEnvironment(process.env);
	const materialDirectoryPath = join(roundDirectoryPath, "material");
	mkdirSync(materialDirectoryPath, { recursive: true });
	const resolvedFrom = runGit(worktreePath, ["rev-parse", "--verify", "--quiet", `${from}^{commit}`], environment, {
		allowFailure: true,
	}).trim();
	if (!resolvedFrom) {
		throw new Error(
			`找不到 --from ${from}。上一轮的快照提交不挂 ref，可能已被 git 回收：改用上一轮 review-snapshot.json 里的 head，并把上一轮的 review.patch 写进 prompt 供参照（从 head 起算看不到对上一轮未提交改动的回退），在汇报里说明。`,
		);
	}
	const { head, commit } = createWorkingStateCommit(worktreePath, materialDirectoryPath, environment, `rvf ${label} snapshot`);
	const changedPaths = runGit(worktreePath, ["diff", "--name-only", ...PLAIN_DIFF_OPTIONS, resolvedFrom, commit], environment)
		.split("\n")
		.filter(Boolean);
	const patchPath = join(materialDirectoryPath, `${label}.patch`);
	writeFileSync(patchPath, runGit(worktreePath, ["diff", ...PLAIN_DIFF_OPTIONS, resolvedFrom, commit], environment));
	const snapshot = {
		label,
		createdAt: new Date().toISOString(),
		worktree: worktreePath,
		head,
		from,
		fromCommit: resolvedFrom,
		snapshotCommit: commit,
		diffCommand: `git diff ${resolvedFrom} ${commit}`,
		changedPaths,
		patchFile: patchPath,
	};
	writeFileSync(join(materialDirectoryPath, `${label}-snapshot.json`), `${JSON.stringify(snapshot, null, "\t")}\n`);
	process.stdout.write(`${JSON.stringify(snapshot, null, "\t")}\n`);
	return 0;
}

function localDateDirectoryNames(isoTimes) {
	const names = new Set();
	for (const iso of isoTimes) {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) continue;
		const pad = (value) => String(value).padStart(2, "0");
		names.add(join(String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate())));
	}
	return [...names];
}

// Codex 的 --json 事件不带模型，实测模型与 effort 从该会话 rollout 的 turn_context 读取。
// rollout 建在首次启动当天的目录里，续接会追加到同一文件，所以查全部调用的起止日期。
function readCodexObservedModel(sessionId, isoTimes, environment) {
	const sessionsRoot = join(environment.CODEX_HOME || join(environment.HOME || homedir(), ".codex"), "sessions");
	for (const dateDirectory of localDateDirectoryNames(isoTimes)) {
		const directoryPath = join(sessionsRoot, dateDirectory);
		if (!existsSync(directoryPath)) continue;
		const rollout = readdirSync(directoryPath).find((name) => name.endsWith(`-${sessionId}.jsonl`));
		if (!rollout) continue;
		let observed = null;
		for (const event of parseJsonLines(readFileSync(join(directoryPath, rollout), "utf8"))) {
			if (event.type === "turn_context" && event.payload?.model) {
				observed = `${event.payload.model}${event.payload.effort ? ` (${event.payload.effort})` : ""}`;
			}
		}
		if (observed) return [observed];
	}
	return null;
}

function writeMeta(seatDirectoryPath, meta) {
	writeFileSync(join(seatDirectoryPath, "meta.json"), `${JSON.stringify(meta, null, "\t")}\n`);
}

function readMeta(seatDirectoryPath) {
	return JSON.parse(readFileSync(join(seatDirectoryPath, "meta.json"), "utf8"));
}

export function resolveReviewerPreferencesPath(environment) {
	const explicitPath = environment?.[REVIEWER_PREFERENCES_PATH_ENV_VAR]?.trim();
	if (explicitPath) return explicitPath;
	return join(environment?.HOME || homedir(), ".local", "share", "cline-kanban", "rvf-reviewer-preferences.json");
}

export function readReviewerPreferences(environment) {
	const path = resolveReviewerPreferencesPath(environment);
	const disabledSeats = Object.create(null);
	if (!existsSync(path)) return { path, disabledSeats };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		const rawDisabled = parsed?.disabledSeats;
		if (Array.isArray(rawDisabled)) {
			for (const entry of rawDisabled) {
				if (typeof entry === "string" && entry.trim()) disabledSeats[entry.trim()] = null;
			}
		} else if (rawDisabled && typeof rawDisabled === "object") {
			for (const [rawSeat, value] of Object.entries(rawDisabled)) {
				const seat = rawSeat.trim();
				if (!seat || value === false || value === null || value === undefined || Array.isArray(value)) continue;
				if (typeof value === "string") {
					disabledSeats[seat] = value.trim() || null;
				} else if (value === true) {
					disabledSeats[seat] = null;
				} else if (typeof value === "object" && value.disabled !== false) {
					disabledSeats[seat] = typeof value.reason === "string" && value.reason.trim() ? value.reason.trim() : null;
				}
			}
		}
	} catch {
		// 本机偏好文件解析失败时按空处理，不阻塞审核。
	}
	return { path, disabledSeats };
}

export function resolveSeatAvailabilityCachePath(environment) {
	const explicitPath = environment?.[SEAT_AVAILABILITY_CACHE_PATH_ENV_VAR]?.trim();
	if (explicitPath) return explicitPath;
	return join(environment?.HOME || homedir(), ".cline", "kanban-test-ephemeral", "rvf-seat-availability-cache.json");
}

export function resolveSeatUnavailableTtlMs(environment) {
	const raw = environment?.[SEAT_UNAVAILABLE_TTL_MS_ENV_VAR]?.trim();
	if (!raw) return DEFAULT_SEAT_UNAVAILABLE_TTL_MS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SEAT_UNAVAILABLE_TTL_MS;
	return parsed;
}

function readSeatAvailabilityCacheDocument(cachePath) {
	if (!existsSync(cachePath)) {
		return { schemaVersion: SEAT_AVAILABILITY_CACHE_SCHEMA_VERSION, entries: {} };
	}
	try {
		const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
		if (parsed && typeof parsed === "object" && parsed.entries && typeof parsed.entries === "object") {
			return { schemaVersion: SEAT_AVAILABILITY_CACHE_SCHEMA_VERSION, entries: { ...parsed.entries } };
		}
	} catch {
		// 缓存损坏时按空处理，不阻塞审核。
	}
	return { schemaVersion: SEAT_AVAILABILITY_CACHE_SCHEMA_VERSION, entries: {} };
}

export function resolveSeatAvailabilityCacheKey(seat, environment, model = SEAT_PROFILES[seat]?.model) {
	const keys = SEAT_PROFILE_ENVIRONMENT_KEYS[seat] ?? ["HOME"];
	const hash = createHash("sha256");
	hash.update(`model=${model ?? ""}\0`);
	for (const key of keys) {
		const value = environment?.[key] ?? "";
		hash.update(`${key}=${value}\0`);
	}
	return `${seat}:${hash.digest("hex").slice(0, 16)}`;
}

function sleepSyncBrief(durationMs) {
	const sharedArray = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(sharedArray, 0, 0, durationMs);
}

function withSeatAvailabilityCacheLock(cachePath, action) {
	try {
		mkdirSync(dirname(cachePath), { recursive: true });
	} catch {
		return null;
	}
	const lockDir = `${cachePath}.lock`;
	let acquired = false;
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			mkdirSync(lockDir);
			acquired = true;
			break;
		} catch (error) {
			if (error?.code !== "EEXIST") return null;
			try {
				const stats = statSync(lockDir);
				if (Date.now() - stats.mtimeMs >= SEAT_AVAILABILITY_LOCK_STALE_MS) {
					rmSync(lockDir, { recursive: true, force: true });
					continue;
				}
			} catch {
				continue;
			}
			sleepSyncBrief(10);
		}
	}
	if (!acquired) return null;
	try {
		return action();
	} catch {
		return null;
	} finally {
		try {
			rmSync(lockDir, { recursive: true, force: true });
		} catch {
			// 忽略锁清理失败。
		}
	}
}

function writeSeatAvailabilityCacheDocument(cachePath, document) {
	const tempPath = `${cachePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(tempPath, `${JSON.stringify(document, null, "\t")}\n`, "utf8");
		renameSync(tempPath, cachePath);
	} catch {
		try {
			rmSync(tempPath, { force: true });
		} catch {
			// 忽略残留临时文件清理失败。
		}
	}
}

export function readActiveSeatUnavailableCacheEntry(
	seat,
	environment,
	nowMs = Date.now(),
	model = SEAT_PROFILES[seat]?.model,
) {
	const ttlMs = resolveSeatUnavailableTtlMs(environment);
	if (ttlMs <= 0) return null;
	const cachePath = resolveSeatAvailabilityCachePath(environment);
	const document = readSeatAvailabilityCacheDocument(cachePath);
	const cacheKey = resolveSeatAvailabilityCacheKey(seat, environment, model);
	const entry = document.entries[cacheKey];
	if (!entry || typeof entry.expiresAtIso !== "string") return null;
	const expiresAtMs = Date.parse(entry.expiresAtIso);
	if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return null;
	return entry;
}

export function recordSeatUnavailableCacheEntry(
	seat,
	reason,
	environment,
	nowMs = Date.now(),
	model = SEAT_PROFILES[seat]?.model,
) {
	const ttlMs = resolveSeatUnavailableTtlMs(environment);
	if (ttlMs <= 0) return null;
	const cachePath = resolveSeatAvailabilityCachePath(environment);
	const cacheKey = resolveSeatAvailabilityCacheKey(seat, environment, model);
	return withSeatAvailabilityCacheLock(cachePath, () => {
		const document = readSeatAvailabilityCacheDocument(cachePath);
		const entry = {
			seat,
			model: model ?? null,
			cacheKey,
			reason: String(reason ?? "unavailable").slice(0, 300),
			recordedAtIso: new Date(nowMs).toISOString(),
			expiresAtIso: new Date(nowMs + ttlMs).toISOString(),
		};
		document.entries[cacheKey] = entry;
		writeSeatAvailabilityCacheDocument(cachePath, document);
		return entry;
	});
}

export function clearSeatUnavailableCacheEntry(seat, environment, model = SEAT_PROFILES[seat]?.model) {
	const cachePath = resolveSeatAvailabilityCachePath(environment);
	if (!existsSync(cachePath)) return;
	const cacheKey = resolveSeatAvailabilityCacheKey(seat, environment, model);
	withSeatAvailabilityCacheLock(cachePath, () => {
		const document = readSeatAvailabilityCacheDocument(cachePath);
		if (!(cacheKey in document.entries)) return;
		delete document.entries[cacheKey];
		writeSeatAvailabilityCacheDocument(cachePath, document);
	});
}

function isProcessAlive(pid) {
	if (!pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function readInvocationOutput(seatDirectoryPath, index) {
	const read = (suffix) => {
		const path = join(seatDirectoryPath, `invocation-${index}.${suffix}`);
		return existsSync(path) ? readFileSync(path, "utf8") : "";
	};
	return { stdoutText: read("stdout"), stderrText: read("stderr"), lastMessageText: read("last-message.md") };
}

async function runInvocation(seatDirectoryPath, meta, kind, text, environment) {
	const index = meta.invocations.length + 1;
	const stdoutPath = join(seatDirectoryPath, `invocation-${index}.stdout`);
	const stderrPath = join(seatDirectoryPath, `invocation-${index}.stderr`);
	const lastMessagePath = join(seatDirectoryPath, `invocation-${index}.last-message.md`);
	if (meta.seat === "agy") {
		// 续接时也按当前规则重写，旧会话能拿到新增的许可。
		const userSettingsPath = join(environment.HOME || homedir(), ".gemini", "antigravity-cli", "settings.json");
		const userSettingsText = existsSync(userSettingsPath) ? readFileSync(userSettingsPath, "utf8") : null;
		writeFileSync(
			join(seatDirectoryPath, "agy-settings.json"),
			`${JSON.stringify(buildAntigravitySessionSettings(userSettingsText, meta.worktree), null, "\t")}\n`,
		);
	}
	const { command, args } = buildSeatInvocation({
		seat: meta.seat,
		kind,
		worktreePath: meta.worktree,
		text,
		sessionId: meta.nativeSessionId,
		lastMessagePath,
		agySettingsPath: join(seatDirectoryPath, "agy-settings.json"),
		claudePermissionMode: meta.claudePermissionMode,
		model: meta.requestedModel,
		effort: meta.requestedEffort,
		codexCommand: meta.seat === "codex" ? (resolvePreferredCodexCommand(environment) ?? "codex") : undefined,
	});
	const record = {
		kind,
		index,
		argv: [command, ...args.slice(0, -1), "<text>"],
		startedAt: new Date().toISOString(),
		finishedAt: null,
		pid: null,
		exitCode: null,
		signal: null,
		worktreeFingerprintBefore: computeWorktreeFingerprint(meta.worktree, environment),
		worktreeFingerprintAfter: null,
		usage: null,
		costUsd: null,
		status: "running",
		statusReason: null,
	};
	meta.invocations.push(record);
	meta.status = "running";
	meta.statusReason = null;
	writeMeta(seatDirectoryPath, meta);

	const stdoutFd = openSync(stdoutPath, "w");
	const stderrFd = openSync(stderrPath, "w");
	const outcome = await new Promise((resolveOutcome) => {
		const child = spawn(command, args, { cwd: meta.worktree, env: environment, stdio: ["ignore", stdoutFd, stderrFd] });
		const forward = (signal) => child.kill(signal);
		let settled = false;
		const settle = (value) => {
			if (settled) return;
			settled = true;
			process.off("SIGINT", forward);
			process.off("SIGTERM", forward);
			resolveOutcome(value);
		};
		record.pid = child.pid ?? null;
		writeMeta(seatDirectoryPath, meta);
		process.on("SIGINT", forward);
		process.on("SIGTERM", forward);
		child.on("error", (error) => settle({ exitCode: null, signal: null, spawnError: error.message }));
		child.on("close", (exitCode, signal) => settle({ exitCode, signal, spawnError: null }));
	});
	closeSync(stdoutFd);
	closeSync(stderrFd);

	record.finishedAt = new Date().toISOString();
	record.exitCode = outcome.exitCode;
	record.signal = outcome.signal;
	let classified;
	let reportText = "";
	try {
		const { stdoutText, stderrText, lastMessageText } = readInvocationOutput(seatDirectoryPath, index);
		const parsed = parseSeatOutput(meta.seat, stdoutText, lastMessageText);
		record.worktreeFingerprintAfter = computeWorktreeFingerprint(meta.worktree, environment);
		record.usage = parsed.usage;
		record.costUsd = parsed.costUsd;
		meta.nativeSessionId = parsed.sessionId ?? meta.nativeSessionId;
		if (meta.seat === "codex" && meta.nativeSessionId) {
			const times = meta.invocations.flatMap((entry) => [entry.startedAt, entry.finishedAt]).filter(Boolean);
			parsed.observedModels = readCodexObservedModel(meta.nativeSessionId, times, environment) ?? meta.observedModels;
		}
		if (parsed.observedModels) meta.observedModels = parsed.observedModels;
		classified = classifySeatOutcome({ ...outcome, parsed, stderrText });
		reportText = parsed.reportText;
	} catch (error) {
		// 解析失败也要把 meta 收口，免得停在 running。
		classified = { status: "interrupted", reason: `解析输出失败：${error instanceof Error ? error.message : String(error)}` };
	}
	record.status = classified.status;
	record.statusReason = classified.reason;
	meta.status = classified.status;
	meta.statusReason = classified.reason;
	meta.worktreeChangedDuringRun = meta.invocations.some(
		(entry) => entry.worktreeFingerprintAfter && entry.worktreeFingerprintAfter !== entry.worktreeFingerprintBefore,
	);
	if (classified.status === "delivered") {
		writeFileSync(join(seatDirectoryPath, "report.md"), reportText);
	}
	// 先把席位终态落盘，再更新可选的本机不可用缓存，确保缓存路径异常绝不会让已结束席位停留在 running。
	writeMeta(seatDirectoryPath, meta);
	try {
		if (classified.status === "delivered") {
			clearSeatUnavailableCacheEntry(meta.seat, environment, meta.requestedModel);
		} else if (classified.status === "unavailable") {
			recordSeatUnavailableCacheEntry(meta.seat, classified.reason, environment, Date.now(), meta.requestedModel);
		}
	} catch {
		// 可选缓存更新失败不影响席位结果与主流程。
	}
	process.stdout.write(
		`${JSON.stringify({ seat: meta.seatName, status: meta.status, statusReason: meta.statusReason, nativeSessionId: meta.nativeSessionId, observedModels: meta.observedModels, report: classified.status === "delivered" ? join(seatDirectoryPath, "report.md") : null, worktreeChangedDuringRun: meta.worktreeChangedDuringRun }, null, "\t")}\n`,
	);
	return classified.status === "delivered" ? 0 : 1;
}

const FIX_REVIEW_ROUND_DIR_PATTERN = /^fix-review(?:[-_].+)?$/i;

function roundDirectoryHasDeliveredSeat(roundDirectoryPath) {
	const seatsDir = join(roundDirectoryPath, "seats");
	if (!existsSync(seatsDir)) return false;
	try {
		for (const entry of readdirSync(seatsDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const metaPath = join(seatsDir, entry.name, "meta.json");
			if (!existsSync(metaPath)) continue;
			try {
				if (JSON.parse(readFileSync(metaPath, "utf8"))?.status === "delivered") return true;
			} catch {
				// 忽略损坏的 meta.json。
			}
		}
	} catch {
		return false;
	}
	return false;
}

export function findPriorDeliveredFixReviewRounds(roundDirectoryPath) {
	const resolvedRound = resolve(roundDirectoryPath);
	const currentName = basename(resolvedRound);
	const ancestors = [];
	let cursor = dirname(resolvedRound);
	while (cursor && cursor !== dirname(cursor)) {
		if (FIX_REVIEW_ROUND_DIR_PATTERN.test(basename(cursor))) ancestors.push(cursor);
		cursor = dirname(cursor);
	}
	if (!FIX_REVIEW_ROUND_DIR_PATTERN.test(currentName) && ancestors.length === 0) return [];

	const prior = new Set();
	for (const ancestor of ancestors) {
		if (roundDirectoryHasDeliveredSeat(ancestor)) prior.add(basename(ancestor));
	}
	const parentDir = dirname(resolvedRound);
	if (FIX_REVIEW_ROUND_DIR_PATTERN.test(currentName) && existsSync(parentDir)) {
		try {
			for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
				if (!entry.isDirectory() || !FIX_REVIEW_ROUND_DIR_PATTERN.test(entry.name)) continue;
				const candidate = join(parentDir, entry.name);
				if (roundDirectoryHasDeliveredSeat(candidate)) prior.add(entry.name);
			}
		} catch {
			// 忽略父目录不可读。
		}
	}
	return [...prior].sort();
}

async function runLaunch(options) {
	const seat = requireOption(options, "seat");
	const selectedProfile = resolveSeatProfileSelection(seat, {
		profile: options.profile ?? "default",
		model: options.model,
		effort: options.effort,
	});
	const worktreePath = realpathSync(resolve(requireOption(options, "worktree")));
	const roundDirectoryPath = resolve(requireOption(options, "round-dir"));
	const recheckJustification =
		typeof options["recheck-justification"] === "string" ? options["recheck-justification"].trim() : null;
	if (options["recheck-justification"] !== undefined && !recheckJustification) {
		throw new Error("--recheck-justification 不能为空");
	}
	const priorDeliveredFixReviews = findPriorDeliveredFixReviewRounds(roundDirectoryPath);
	if (priorDeliveredFixReviews.length > 0 && !recheckJustification) {
		throw new Error(
			`检测到已有已交付的修复复审（${priorDeliveredFixReviews.join("、")}）。追加复查前请先回答元问题：该复查是否值得？上一轮是否产出了足够有价值的有效发现？确认值得时请传入 --recheck-justification "<简要依据>"。`,
		);
	}
	const promptText = readFileSync(resolve(requireOption(options, "prompt-file")), "utf8");
	const seatName = options["seat-name"] ?? seat;
	if (!/^[a-z0-9-]+$/.test(seatName)) throw new Error("--seat-name 只能用小写字母、数字和连字符");
	const claudePermissionMode =
		seat === "claude" ? resolveClaudePermissionMode(requireOption(options, "claude-permission-mode")) : null;
	const seatDirectoryPath = join(roundDirectoryPath, "seats", seatName);
	if (existsSync(join(seatDirectoryPath, "meta.json"))) {
		throw new Error(`${seatDirectoryPath} 已有记录：续接用 resume，另派一席换 --seat-name`);
	}
	const { environment, removedKeys } = buildReviewerEnvironment(process.env);
	const meta = {
		schemaVersion: META_SCHEMA_VERSION,
		seatName,
		seat,
		harness: selectedProfile.harness,
		requestedProfile: selectedProfile.profile,
		requestedModel: selectedProfile.model,
		requestedEffort: selectedProfile.effort,
		observedModels: null,
		nativeSessionId: seat === "claude" ? randomUUID() : null,
		// agy 续接后 result.usage 累计了同一会话的前序调用，汇总时取最后一次，不再相加。
		usageIsCumulativeAcrossInvocations: seat === "agy",
		worktree: worktreePath,
		claudePermissionMode,
		...(recheckJustification ? { recheckJustification } : {}),
		removedEnvironmentKeys: removedKeys,
		status: "running",
		statusReason: null,
		worktreeChangedDuringRun: false,
		invocations: [],
	};
	if (options["dry-run"]) {
		const { command, args } = buildSeatInvocation({
			seat,
			kind: "launch",
			worktreePath,
			text: "<prompt>",
			sessionId: meta.nativeSessionId,
			lastMessagePath: join(seatDirectoryPath, "invocation-1.last-message.md"),
			agySettingsPath: join(seatDirectoryPath, "agy-settings.json"),
			claudePermissionMode,
			model: meta.requestedModel,
			effort: meta.requestedEffort,
			codexCommand: seat === "codex" ? (resolvePreferredCodexCommand(environment) ?? "codex") : undefined,
		});
		process.stdout.write(
			`${JSON.stringify({ command, args, cwd: worktreePath, removedEnvironmentKeys: removedKeys, ...(recheckJustification ? { recheckJustification } : {}) }, null, "\t")}\n`,
		);
		return 0;
	}
	mkdirSync(seatDirectoryPath, { recursive: true });
	writeFileSync(join(seatDirectoryPath, "prompt.md"), promptText);
	if (!options["force-recheck-seat"]) {
		const preferences = readReviewerPreferences(environment);
		if (Object.hasOwn(preferences.disabledSeats, seat)) {
			const disabledReason = preferences.disabledSeats[seat];
			meta.nativeSessionId = null;
			meta.status = "unavailable";
			meta.statusReason = `本机配置已禁用 ${seat} 席${disabledReason ? `：${disabledReason}` : ""}（可用 --force-recheck-seat 复探）`;
			meta.disabledByPreferences = { path: preferences.path, reason: disabledReason };
			writeMeta(seatDirectoryPath, meta);
			process.stdout.write(
				`${JSON.stringify({ seat: meta.seatName, status: meta.status, statusReason: meta.statusReason, nativeSessionId: meta.nativeSessionId, observedModels: meta.observedModels, report: null, worktreeChangedDuringRun: false, disabledByPreferences: true }, null, "\t")}\n`,
			);
			return 1;
		}
	}
	const cliReachable =
		seat === "codex" ? Boolean(resolvePreferredCodexCommand(environment)) : isCommandAvailableOnPath(seat, environment);
	if (!cliReachable) {
		meta.nativeSessionId = null;
		meta.status = "unavailable";
		meta.statusReason = `PATH 中未找到 ${seat} 命令`;
		writeMeta(seatDirectoryPath, meta);
		process.stdout.write(
			`${JSON.stringify({ seat: meta.seatName, status: meta.status, statusReason: meta.statusReason, nativeSessionId: meta.nativeSessionId, observedModels: meta.observedModels, report: null, worktreeChangedDuringRun: false, missingCli: true }, null, "\t")}\n`,
		);
		return 1;
	}
	if (!options["force-recheck-seat"]) {
		const cachedUnavailable = readActiveSeatUnavailableCacheEntry(seat, environment, Date.now(), meta.requestedModel);
		if (cachedUnavailable) {
			// 未实际启动子进程时清空预生成的原生会话 ID，避免 summary 显示虚构 ID 或被 resume 误用。
			meta.nativeSessionId = null;
			meta.status = "unavailable";
			meta.statusReason = `命中不可用缓存（${cachedUnavailable.recordedAtIso} 起至 ${cachedUnavailable.expiresAtIso}，可用 --force-recheck-seat 复探）：${cachedUnavailable.reason}`;
			meta.availabilityCacheHit = cachedUnavailable;
			writeMeta(seatDirectoryPath, meta);
			process.stdout.write(
				`${JSON.stringify({ seat: meta.seatName, status: meta.status, statusReason: meta.statusReason, nativeSessionId: meta.nativeSessionId, observedModels: meta.observedModels, report: null, worktreeChangedDuringRun: false, availabilityCacheHit: true }, null, "\t")}\n`,
			);
			return 1;
		}
	}
	return runInvocation(seatDirectoryPath, meta, "launch", promptText, environment);
}

export function buildDefaultResumeMessage(meta) {
	const reason = meta.statusReason ? `（中断原因：${meta.statusReason}）` : "";
	return `上一次运行在交付报告前中断了${reason}。请从中断处继续完成审核，最后按原要求交付一份完整报告（包括之前已确认的发现）。`;
}

// 启动器在子进程结束前退出时，meta 停在 running、可能缺会话 ID 与结束指纹。续接前从已落盘的输出补回会话 ID，
// 以当前工作树补算结束指纹（那次调用期间的改动才会被标出），并把那次调用收口。
function recoverAbandonedInvocation(seatDirectoryPath, meta, environment) {
	const last = meta.invocations.at(-1);
	if (meta.status === "running" && last && last.status === "running") {
		last.status = "interrupted";
		last.statusReason = "启动器在子进程结束前退出";
		last.worktreeFingerprintAfter ??= computeWorktreeFingerprint(meta.worktree, environment);
		meta.status = "interrupted";
		meta.statusReason = last.statusReason;
		meta.worktreeChangedDuringRun = meta.invocations.some(
			(entry) => entry.worktreeFingerprintAfter && entry.worktreeFingerprintAfter !== entry.worktreeFingerprintBefore,
		);
	}
	if (!meta.nativeSessionId) {
		for (const entry of [...meta.invocations].reverse()) {
			const { stdoutText, lastMessageText } = readInvocationOutput(seatDirectoryPath, entry.index);
			const sessionId = parseSeatOutput(meta.seat, stdoutText, lastMessageText).sessionId;
			if (sessionId) {
				meta.nativeSessionId = sessionId;
				break;
			}
		}
	}
	writeMeta(seatDirectoryPath, meta);
}

async function runResume(options) {
	const seatDirectoryPath = resolve(requireOption(options, "seat-dir"));
	const meta = readMeta(seatDirectoryPath);
	const running = meta.invocations.at(-1);
	if (meta.status === "running" && isProcessAlive(running?.pid)) {
		throw new Error(`该席仍在运行（pid ${running.pid}），等它结束再续接`);
	}
	const { environment } = buildReviewerEnvironment(process.env);
	if (!options["dry-run"]) recoverAbandonedInvocation(seatDirectoryPath, meta, environment);
	if (!meta.nativeSessionId) throw new Error("没有原生会话 ID，无法续接；按 skill 换 --seat-name 另派一席");
	const messageText = options["message-file"]
		? readFileSync(resolve(options["message-file"]), "utf8")
		: buildDefaultResumeMessage(meta);
	if (options["dry-run"]) {
		const { command, args } = buildSeatInvocation({
			seat: meta.seat,
			kind: "resume",
			worktreePath: meta.worktree,
			text: messageText,
			sessionId: meta.nativeSessionId,
			lastMessagePath: join(seatDirectoryPath, `invocation-${meta.invocations.length + 1}.last-message.md`),
			agySettingsPath: join(seatDirectoryPath, "agy-settings.json"),
			claudePermissionMode: meta.claudePermissionMode,
			model: meta.requestedModel,
			effort: meta.requestedEffort,
			codexCommand: meta.seat === "codex" ? (resolvePreferredCodexCommand(environment) ?? "codex") : undefined,
		});
		process.stdout.write(`${JSON.stringify({ command, args, cwd: meta.worktree }, null, "\t")}\n`);
		return 0;
	}
	return runInvocation(seatDirectoryPath, meta, "resume", messageText, environment);
}

// 有调用缺用量时，已知部分只是下限（lowerBound）；全部未知时为 null。unknown 不记作 0。
function summarizeUsage(meta) {
	const invocations = meta.invocations;
	const knownIndexes = invocations.flatMap((entry, index) => (entry.usage ? [index] : []));
	if (knownIndexes.length === 0) return null;
	const fields = ["inputTokens", "cachedInputTokens", "outputTokens"];
	if (meta.usageIsCumulativeAcrossInvocations) {
		const lastKnown = knownIndexes.at(-1);
		return {
			...Object.fromEntries(fields.map((field) => [field, invocations[lastKnown].usage[field] ?? null])),
			lowerBound: lastKnown < invocations.length - 1,
		};
	}
	const known = knownIndexes.map((index) => invocations[index].usage);
	return {
		...Object.fromEntries(
			fields.map((field) => [
				field,
				known.some((usage) => usage[field] === null || usage[field] === undefined)
					? null
					: known.reduce((sum, usage) => sum + usage[field], 0),
			]),
		),
		lowerBound: known.length < invocations.length,
	};
}

const STATUS_LABELS = { delivered: "已交付", interrupted: "中断", unavailable: "不可用", running: "运行中" };

export function summarizeRound(metas, { minDelivered = 2, now = Date.now() } = {}) {
	const seats = metas.map((meta) => {
		const last = meta.invocations.at(-1);
		const stale = meta.status === "running" && !isProcessAlive(last?.pid);
		// 耗时是各次调用运行时长之和，不含中断到续接之间的空闲；进程已不在的调用时长未知。
		let durationMs = 0;
		for (const entry of meta.invocations) {
			if (entry.finishedAt) {
				durationMs += Date.parse(entry.finishedAt) - Date.parse(entry.startedAt);
			} else if (entry.status === "running" && isProcessAlive(entry.pid)) {
				durationMs += now - Date.parse(entry.startedAt);
			} else {
				durationMs = null;
				break;
			}
		}
		const costs = meta.invocations.map((entry) => entry.costUsd);
		const knownCosts = costs.filter((value) => typeof value === "number");
		return {
			seatName: meta.seatName,
			harness: meta.harness,
			requested:
				meta.requestedModel || meta.requestedEffort
					? `${meta.requestedModel ?? "default"} · ${meta.requestedEffort ?? "default"}`
					: "default",
			observedModels: meta.observedModels,
			nativeSessionId: meta.nativeSessionId,
			status: meta.status,
			statusLabel: `${STATUS_LABELS[meta.status] ?? meta.status}${stale ? "（进程已不在）" : ""}`,
			statusReason: meta.statusReason,
			durationMs: meta.invocations.length > 0 ? durationMs : null,
			launches: meta.invocations.filter((entry) => entry.kind === "launch").length,
			resumes: meta.invocations.filter((entry) => entry.kind === "resume").length,
			usage: summarizeUsage(meta),
			costUsd: knownCosts.length > 0 ? knownCosts.reduce((sum, value) => sum + value, 0) : null,
			costIsLowerBound: knownCosts.length > 0 && knownCosts.length < costs.length,
			worktreeChangedDuringRun: meta.worktreeChangedDuringRun === true,
		};
	});
	const delivered = seats.filter((seat) => seat.status === "delivered").length;
	return { dispatched: seats.length, delivered, minDelivered, degraded: delivered < minDelivered, seats };
}

function formatNumber(value) {
	return value === null || value === undefined ? "unknown" : value.toLocaleString("en-US");
}

export function renderRoundSummaryMarkdown(summary) {
	const lines = [
		"| 席位 | harness | 请求模型 · effort | 实测模型 | 原生会话 ID | 状态 | 运行耗时 | 启动/续接 | 输入（其中缓存）/输出 token | 费用 | 工作树变化 |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
	];
	for (const seat of summary.seats) {
		const usage = seat.usage
			? `${seat.usage.lowerBound ? "≥ " : ""}${formatNumber(seat.usage.inputTokens)}（${formatNumber(seat.usage.cachedInputTokens)}）/ ${formatNumber(seat.usage.outputTokens)}`
			: "unknown";
		const cost = seat.costUsd === null ? "unknown" : `${seat.costIsLowerBound ? "≥ " : ""}$${seat.costUsd.toFixed(2)}`;
		const status = seat.statusReason ? `${seat.statusLabel}：${seat.statusReason.replaceAll("\n", " ").replaceAll("|", "\\|")}` : seat.statusLabel;
		lines.push(
			`| ${seat.seatName} | ${seat.harness} | ${seat.requested} | ${seat.observedModels?.join("、") ?? "unknown"} | ${seat.nativeSessionId ?? "unknown"} | ${status} | ${seat.durationMs === null ? "unknown" : `${(seat.durationMs / 60000).toFixed(1)} 分`} | ${seat.launches}/${seat.resumes} | ${usage} | ${cost} | ${seat.worktreeChangedDuringRun ? "**有变化**" : "无"} |`,
		);
	}
	lines.push("", `派出 ${summary.dispatched} 席，交付 ${summary.delivered} 席。`);
	if (summary.degraded) {
		lines.push(`**交付不足 ${summary.minDelivered} 席：本轮降级，补足至少 ${summary.minDelivered} 席后才能收尾。**`);
	}
	return `${lines.join("\n")}\n`;
}

function runSummary(options) {
	const seatsDirectoryPath = join(resolve(requireOption(options, "round-dir")), "seats");
	const minDelivered = options["min-delivered"] === undefined ? 2 : Number(options["min-delivered"]);
	if (!Number.isInteger(minDelivered) || minDelivered < 1) throw new Error("--min-delivered 必须是正整数");
	const metas = existsSync(seatsDirectoryPath)
		? readdirSync(seatsDirectoryPath)
				.sort()
				.filter((name) => existsSync(join(seatsDirectoryPath, name, "meta.json")))
				.map((name) => readMeta(join(seatsDirectoryPath, name)))
		: [];
	const summary = summarizeRound(metas, { minDelivered });
	process.stdout.write(options.json ? `${JSON.stringify(summary, null, "\t")}\n` : renderRoundSummaryMarkdown(summary));
	return 0;
}

function isCommandAvailableOnPath(command, environment) {
	const pathValue = environment?.PATH ?? "";
	if (!pathValue) return false;
	for (const directory of pathValue.split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, command);
		try {
			const stats = statSync(candidate);
			if (!stats.isFile()) continue;
			accessSync(candidate, fsConstants.X_OK);
			return true;
		} catch {
			// 继续检查后续 PATH 目录。
		}
	}
	return false;
}

export function summarizeSeats(environment, { nowMs = Date.now() } = {}) {
	const preferences = readReviewerPreferences(environment);
	const cachePath = resolveSeatAvailabilityCachePath(environment);
	const seats = Object.entries(SEAT_PROFILES).map(([seat, profile]) => {
		const backup = Object.hasOwn(BACKUP_SEAT_PROFILES, seat) ? BACKUP_SEAT_PROFILES[seat] : null;
		const isDisabled = Object.hasOwn(preferences.disabledSeats, seat);
		const disabledReason = isDisabled ? preferences.disabledSeats[seat] : null;
		const cliAvailable = isDisabled
			? true
			: seat === "codex"
				? Boolean(resolvePreferredCodexCommand(environment))
				: isCommandAvailableOnPath(seat, environment);
		const cachedUnavailable =
			isDisabled || !cliAvailable
				? null
				: readActiveSeatUnavailableCacheEntry(seat, environment, nowMs, profile.model);
		const backupCachedUnavailable =
			!backup || isDisabled || !cliAvailable
				? null
				: readActiveSeatUnavailableCacheEntry(seat, environment, nowMs, backup.model);
		const availability = isDisabled
			? "disabled"
			: !cliAvailable
				? "missing_cli"
				: cachedUnavailable
					? "cached_unavailable"
					: "available";
		const backupAvailability = !backup
			? null
			: isDisabled
				? "disabled"
				: !cliAvailable
					? "missing_cli"
					: backupCachedUnavailable
						? "cached_unavailable"
						: "available";
		const reason = isDisabled
			? disabledReason
			: !cliAvailable
				? `PATH 中未找到 ${seat} 命令`
				: (cachedUnavailable?.reason ?? null);
		const backupReason = !backup
			? null
			: isDisabled
				? disabledReason
				: !cliAvailable
					? `PATH 中未找到 ${seat} 命令`
					: (backupCachedUnavailable?.reason ?? null);
		return {
			seat,
			harness: profile.harness,
			defaultModel: profile.model,
			defaultEffort: profile.effort,
			backupModel: backup?.model ?? null,
			backupEffort: backup?.effort ?? null,
			availability,
			backupAvailability,
			reason,
			cacheExpiresAtIso: cachedUnavailable?.expiresAtIso ?? null,
			backupReason,
			backupCacheExpiresAtIso: backupCachedUnavailable?.expiresAtIso ?? null,
		};
	});
	return { preferencesPath: preferences.path, cachePath, seats };
}

export function renderSeatsMarkdown(report) {
	const lines = [
		"| 席位 | harness | 默认模型 · effort | 补位模型 · effort | 状态 | 说明 |",
		"| --- | --- | --- | --- | --- | --- |",
	];
	for (const seat of report.seats) {
		const backupBase = seat.backupModel ? `${seat.backupModel} · ${seat.backupEffort}` : "—";
		const backupSuffix =
			seat.backupModel && seat.backupAvailability && seat.backupAvailability !== seat.availability
				? seat.backupAvailability === "available"
					? "（可用）"
					: seat.backupAvailability === "cached_unavailable"
						? `（临时不可用至 ${seat.backupCacheExpiresAtIso}）`
						: ""
				: "";
		const backup = `${backupBase}${backupSuffix}`;
		const statusLabel =
			seat.availability === "available"
				? "可用"
				: seat.availability === "disabled"
					? "本机已禁用"
					: seat.availability === "missing_cli"
						? "未安装/不可达"
						: `临时不可用（至 ${seat.cacheExpiresAtIso}）`;
		const reasonParts = [];
		if (seat.reason) reasonParts.push(seat.reason);
		if (seat.backupAvailability === "cached_unavailable" && seat.backupReason) {
			reasonParts.push(`补位：${seat.backupReason}`);
		}
		const reason =
			reasonParts.length > 0 ? reasonParts.join("；").replaceAll("\n", " ").replaceAll("|", "\\|") : "—";
		const defaultSpec =
			seat.defaultModel || seat.defaultEffort
				? `${seat.defaultModel ?? "default"} · ${seat.defaultEffort ?? "default"}`
				: "default（跟随 CLI 配置）";
		lines.push(`| ${seat.seat} | ${seat.harness} | ${defaultSpec} | ${backup} | ${statusLabel} | ${reason} |`);
	}
	const availableSeats = report.seats
		.filter((seat) => seat.availability === "available" || seat.backupAvailability === "available")
		.map((seat) => (seat.availability === "available" ? seat.seat : `${seat.seat}（仅补位）`));
	lines.push("", `当前可用提供方：${availableSeats.length > 0 ? availableSeats.join("、") : "无"}（${availableSeats.length} 家）。`);
	return `${lines.join("\n")}\n`;
}

function runSeats(options) {
	const { environment } = buildReviewerEnvironment(process.env);
	const report = summarizeSeats(environment);
	process.stdout.write(options.json ? `${JSON.stringify(report, null, "\t")}\n` : renderSeatsMarkdown(report));
	return 0;
}

function requireOption(options, name) {
	const value = options[name];
	if (typeof value !== "string" || value.length === 0) throw new Error(`缺少 --${name}`);
	return value;
}

const SUBCOMMAND_OPTIONS = {
	snapshot: { values: ["worktree", "round-dir", "label", "from"], flags: [] },
	launch: {
		values: [
			"seat",
			"worktree",
			"round-dir",
			"prompt-file",
			"seat-name",
			"profile",
			"model",
			"effort",
			"claude-permission-mode",
			"recheck-justification",
		],
		flags: ["dry-run", "force-recheck-seat"],
	},
	resume: { values: ["seat-dir", "message-file"], flags: ["dry-run"] },
	summary: { values: ["round-dir", "min-delivered"], flags: ["json"] },
	seats: { values: [], flags: ["json"] },
};

export function parseArguments(argv) {
	const [subcommand, ...rest] = argv;
	const spec = SUBCOMMAND_OPTIONS[subcommand];
	if (!spec) throw new Error("用法：launch-rvf-reviewer.mjs <snapshot|launch|resume|summary|seats> …（见文件开头）");
	const options = {};
	for (let index = 0; index < rest.length; index += 1) {
		const token = rest[index];
		if (!token.startsWith("--")) throw new Error(`无法识别的参数：${token}`);
		const name = token.slice(2);
		if (spec.flags.includes(name)) {
			options[name] = true;
			continue;
		}
		if (!spec.values.includes(name)) throw new Error(`${subcommand} 不接受 --${name}`);
		const value = rest[index + 1];
		if (value === undefined || value.startsWith("--")) throw new Error(`--${name} 缺少取值`);
		options[name] = value;
		index += 1;
	}
	return { subcommand, options };
}

async function main() {
	const { subcommand, options } = parseArguments(process.argv.slice(2));
	if (subcommand === "snapshot") return runSnapshot(options);
	if (subcommand === "launch") return runLaunch(options);
	if (subcommand === "resume") return runResume(options);
	if (subcommand === "seats") return runSeats(options);
	return runSummary(options);
}

// 经 .claude/skills 软链调用时 argv[1] 是软链路径，而 import.meta.url 已解析到真实路径。
// 被其他模块导入时 argv[1] 可能不是存在的文件，此时不执行 main。
function isInvokedAsMainModule() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === fileURLToPath(import.meta.url);
	} catch {
		return false;
	}
}

if (isInvokedAsMainModule()) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 2;
		},
	);
}
