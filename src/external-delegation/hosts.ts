import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { encodeClaudeProjectDirectoryName } from "../agent-session-history/bounded-agent-transcript-reader";
import { resolvePreferredCodexBinary } from "../codex-conversation-storage/resolve-preferred-codex-binary";
import { loadRefreshedKimiManagedModelCatalog } from "../terminal/kimi-latest-managed-stable-model-selection";
import { parseClaudeHelpModelAliases, parseCodexModelCatalog } from "../terminal/terminal-agent-model-selection";
export const agents = ["claude", "agy", "codex", "kimi"] as const;
export type Host = { agent: (typeof agents)[number]; available: boolean; models: string[]; reason?: string };
export type Outcome = { report: string; nativeId?: string; model?: string; raw: string };

// 普通 Git 查询与原设备命令保持无凭据的基础环境，只有对应的宿主进程继承自己的认证。
const credentials = {
	claude: [
		"CLAUDE_CONFIG_DIR",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"ANTHROPIC_API_KEY",
		"ANTHROPIC_AUTH_TOKEN",
		"ANTHROPIC_BASE_URL",
	],
	codex: ["CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
	kimi: ["KIMI_CODE_HOME", "KIMI_API_KEY", "MOONSHOT_API_KEY"],
	agy: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
};
export function hostEnvironment(agent?: Host["agent"]) {
	const env: NodeJS.ProcessEnv = {};
	for (const key of [
		"HOME",
		"PATH",
		"USER",
		"LOGNAME",
		"LANG",
		"LC_ALL",
		"TMPDIR",
		"SHELL",
		"TERM",
		"HTTPS_PROXY",
		"HTTP_PROXY",
		"NO_PROXY",
		"http_proxy",
		"https_proxy",
		"no_proxy",
		"ALL_PROXY",
		"all_proxy",
		"XDG_CONFIG_HOME",
		...(agent ? credentials[agent] : []),
		"SSL_CERT_FILE",
		"NODE_EXTRA_CA_CERTS",
	]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	if (agent === "kimi") {
		env.KIMI_CLI_NO_AUTO_UPDATE = "1";
		env.KIMI_CODE_TRUST_WORKSPACE = "1";
	}
	return env;
}

let kimiCatalog: { key: string; until: number; value: Promise<string[]> } | undefined;
async function kimiModels(env: NodeJS.ProcessEnv) {
	const key = JSON.stringify([env.HOME, env.KIMI_CODE_HOME, env.PATH]);
	if (kimiCatalog?.key === key && kimiCatalog.until > Date.now()) return kimiCatalog.value;
	const value = loadRefreshedKimiManagedModelCatalog({ env }).then((rows) => rows.map((row) => row.model));
	kimiCatalog = { key, value, until: Date.now() + 60_000 };
	try {
		return await value;
	} catch (error) {
		if (kimiCatalog?.value === value) kimiCatalog = undefined;
		throw error;
	}
}

async function executable(agent: Host["agent"], environment: NodeJS.ProcessEnv) {
	return agent === "codex" ? resolvePreferredCodexBinary({ environment, cwd: homedir() }) : agent;
}

export async function discoverHost(agent: Host["agent"]): Promise<Host> {
	try {
		const args = { agy: ["models"], claude: ["--help"], codex: ["debug", "models"], kimi: ["--version"] }[agent];
		const env = hostEnvironment(agent);
		const binary = await executable(agent, env);
		const probe = (argv: string[]) =>
			promisify(execFile)(binary, argv, {
				cwd: homedir(),
				env,
				timeout: 15000,
				maxBuffer: 4 * 1024 * 1024,
			});
		if (agent === "claude") {
			const { stdout } = await probe(["auth", "status", "--json"]);
			if (z.object({ loggedIn: z.boolean() }).parse(JSON.parse(stdout)).loggedIn !== true)
				throw new Error("Claude 尚未登录。");
		} else if (agent === "codex") await probe(["login", "status"]);
		const { stdout } = await probe(args);
		let models: string[];
		if (agent === "agy") {
			models = stripVTControlCharacters(stdout)
				.split(/\r?\n/)
				.map((line) => line.trim().split(/\s+/)[0] ?? "")
				.filter((id) => /^[\w.]+-[\w.-]+$/.test(id));
		} else if (agent === "kimi") {
			models = await kimiModels(env);
		} else {
			models = (agent === "claude" ? parseClaudeHelpModelAliases : parseCodexModelCatalog)(stdout).map(
				(item) => item.modelId,
			);
		}
		if (!models.length) throw new Error("没有可用模型");
		return { agent, available: true, models: [...new Set(models)] };
	} catch (error) {
		return { agent, available: false, models: [], reason: String(error).slice(0, 500) };
	}
}

const eventSchema = z.object({
	type: z.string().optional(),
	role: z.string().optional(),
	event: z.string().optional(),
	session_id: z.string().optional(),
	sessionId: z.string().optional(),
	thread_id: z.string().optional(),
	conversation_id: z.string().optional(),
	model: z.string().optional(),
	modelUsage: z.record(z.string(), z.unknown()).optional(),
	item: z.object({ type: z.string(), text: z.string().optional() }).optional(),
	init: z.object({ model: z.string().optional() }).optional(),
	result: z
		.union([
			z.string(),
			z.object({
				status: z.string(),
				response: z.string().optional(),
				conversation_id: z.string().optional(),
				error: z.unknown().optional(),
				denied_actions: z.array(z.unknown()).optional(),
			}),
		])
		.optional(),
	content: z.union([z.string(), z.array(z.object({ text: z.string().optional() }))]).optional(),
	is_error: z.boolean().optional(),
	subtype: z.string().optional(),
	error_message: z.string().optional(),
});
// CLI 可能混入版本提示，Claude 的 json 输出还允许完整对象和消息数组。
function* messages(raw: string): Generator<unknown> {
	const clean = stripVTControlCharacters(raw).trim();
	const first = clean.search(/^(?:\{|\[)/m);
	if (first < 0) return;
	try {
		const data = JSON.parse(clean.slice(first));
		if (Array.isArray(data)) yield* data;
		else yield data;
		return;
	} catch {
		for (const line of clean.split("\n")) {
			try {
				const data = JSON.parse(line);
				if (Array.isArray(data)) yield* data;
				else yield data;
			} catch {
				/* 非协议行保留在原始报告。 */
			}
		}
	}
}
// 只认对应宿主协议原件，不从提示、报告正文或错误信息猜测会话。
function observeSession(agent: Host["agent"], raw: string, save: (id: string) => void) {
	for (const message of messages(raw)) {
		const event = eventSchema.safeParse(message).data;
		if (!event) continue;
		if (agent === "agy" && event.event === "init" && event.conversation_id) save(event.conversation_id);
		if (
			agent === "agy" &&
			event.event === "result" &&
			typeof event.result === "object" &&
			event.result.conversation_id
		)
			save(event.result.conversation_id);
		if (agent === "codex" && event.type === "thread.started" && event.thread_id) save(event.thread_id);
		if (agent === "claude" && event.type === "result" && event.session_id) save(event.session_id);
		if (agent === "kimi" && (event.role === "meta" || event.role === "assistant")) {
			const id = event.sessionId || event.session_id;
			if (id) save(id);
		}
	}
}

export function parseHostReport(agent: Host["agent"], raw: string): Outcome {
	let nativeId: string | undefined,
		model: string | undefined,
		report = "",
		complete = false;
	for (const message of messages(raw)) {
		const parsed = eventSchema.safeParse(message);
		if (!parsed.success) continue;
		const event = parsed.data;
		nativeId = event.session_id || event.sessionId || event.thread_id || event.conversation_id || nativeId;
		model = event.model || event.init?.model || model;
		if (agent === "claude" && event.type === "result") {
			if (event.is_error || event.subtype !== "success") throw new Error(String(event.result || event.subtype));
			model = Object.keys(event.modelUsage ?? {})[0] ?? model;
			if (typeof event.result === "string") report = event.result;
			complete = true;
		} else if (agent === "codex") {
			if (event.type === "turn.failed") throw new Error(JSON.stringify(message));
			if (event.type === "item.completed" && event.item?.type === "agent_message") report = event.item.text ?? "";
			if (event.type === "turn.completed") complete = true;
		} else if (agent === "agy" && event.event === "result" && typeof event.result === "object") {
			nativeId = event.result.conversation_id || nativeId;
			if (event.result.denied_actions?.length) throw new Error("Antigravity 工具操作被拒绝，无法确认报告完整。");
			if (event.result.status !== "SUCCESS")
				throw new Error(JSON.stringify(event.result.error ?? event.result.status));
			report = event.result.response ?? "";
			complete = true;
		} else if (agent === "kimi") {
			if (event.role === "meta" && event.error_message) throw new Error(event.error_message);
			if (event.role === "assistant") {
				report =
					typeof event.content === "string" ? event.content : (event.content?.map((p) => p.text).join("\n") ?? "");
				complete = true;
			}
		}
	}
	if (!complete || !report.trim()) throw new Error("未收到宿主成功终态或报告");
	return { report, model, nativeId, raw };
}

export function executeProcess(
	command: string,
	args: string[],
	cwd: string,
	signal: AbortSignal,
	input = "",
	env: NodeJS.ProcessEnv = hostEnvironment(),
	onLine?: (line: string) => void,
): Promise<string> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { env, cwd, detached: true, stdio: "pipe" });
		let raw = "",
			stderr = "",
			overflow = false;
		let timer: NodeJS.Timeout | undefined;
		let offset = 0;
		let observationError: Error | undefined;
		const kill = (kind: NodeJS.Signals) => {
			if (child.pid)
				try {
					process.kill(-child.pid, kind);
				} catch {
					/* 已退出 */
				}
		};
		const stop = () => {
			if (!timer) {
				kill("SIGTERM");
				timer = setTimeout(() => kill("SIGKILL"), 2000);
			}
		};
		signal.addEventListener("abort", stop, { once: true });
		child.stdin.on("error", () => {});
		child.stdin.end(input);
		child.stdout.setEncoding("utf8").on("data", (data: string) => {
			if (!overflow) raw += data;
			if (raw.length > 16 * 1024 * 1024) {
				overflow = true;
				stop();
			}
			if (!onLine || overflow || observationError || !data.includes("\n")) return;
			try {
				for (let end = raw.indexOf("\n", offset); end >= 0; end = raw.indexOf("\n", offset)) {
					onLine(raw.slice(offset, end));
					offset = end + 1;
				}
			} catch (error) {
				observationError = error instanceof Error ? error : new Error(String(error));
				stop();
			}
		});
		child.stderr.setEncoding("utf8").on("data", (data: string) => {
			stderr = (stderr + data).slice(-4000);
		});
		child.on("error", (error) => reject(Object.assign(error, { raw })));
		child.on("close", (code) => {
			signal.removeEventListener("abort", stop);
			if (timer) {
				clearTimeout(timer);
				kill("SIGKILL");
			}
			if (observationError) reject(Object.assign(observationError, { raw }));
			else if (signal.aborted || overflow || code !== 0)
				reject(Object.assign(new Error(overflow ? "输出超限" : stderr || `宿主退出 ${code}`), { raw }));
			else resolve(raw);
		});
	});
}

export async function runHost(
	host: Host,
	options: {
		cwd: string;
		owner: string;
		model?: string;
		prompt: string;
		nativeId?: string;
		write: boolean;
		onNativeId?: (id: string) => void;
	},
	signal: AbortSignal,
) {
	const { model, prompt, nativeId, write } = options;
	const cwd = await realpath(options.cwd);
	const owner = await realpath(options.owner);
	const env = hostEnvironment(host.agent);
	const executablePath = await executable(host.agent, env);
	const selection = model ? ["--model", model] : [];
	const readTools = [
		"read_file",
		"list_dir",
		"grep_search",
		"find_by_name",
		"view_file",
		"view_file_outline",
		"codebase_search",
	];
	const promptPath =
		(host.agent === "kimi" || host.agent === "agy") && Buffer.byteLength(prompt) > 32 * 1024
			? join(cwd, `.delegation-${randomUUID()}.md`)
			: undefined;
	const body = promptPath
		? `请先完整读取工作区中的 ${promptPath}，以其内容作为本轮完整任务请求。此文件仅为传输材料，勿修改或纳入报告。`
		: prompt;
	// 权限提示须在 argv 内可见，即使正文单独放在材料文件里。
	const tools = host.agent === "agy" ? readTools.join("、") : "可用的文件与搜索工具";
	const restriction =
		host.agent === "codex"
			? "仅可在只读沙箱中查阅候选文件。禁止执行测试或写入。"
			: `仅可使用${tools}查阅候选文件。禁止执行命令、测试或写入。`;
	const text = write
		? body
		: `只读冻结副本，没有 Git 仓库。${restriction}如任务要求不调用工具，请遵守更严格的限制。缺少的证据请在报告中注明。\n${body}`;
	const args = {
		claude: [
			"-p",
			"--output-format",
			"json",
			"--restricted",
			"--setting-sources",
			"",
			"--settings",
			JSON.stringify({ disableAllHooks: true, disableSkillShellExecution: true }),
			"--permission-mode",
			"dontAsk",
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--tools",
			write ? "Read,Grep,Glob,Edit,Write" : "Read,Grep,Glob",
			"--allowedTools",
			write ? "Read,Grep,Glob,Edit,Write" : "Read,Grep,Glob",
			...selection,
			...(nativeId ? ["--resume", nativeId] : []),
		],
		agy: [
			"--no-server",
			"--disable-slash-commands",
			"--settings",
			JSON.stringify({
				trustedWorkspaces: [cwd],
				permissions: { allow: readTools.flatMap((tool) => [tool, `${tool}(*)`, `${tool}(**)`]) },
			}),
			"--mode",
			write ? "accept-edits" : "plan",
			"--output-format",
			"stream-json",
			...selection,
			...(nativeId ? ["--conversation", nativeId] : []),
			"-p",
			` ${text}`,
		],
		kimi: [
			...(write ? ["--auto"] : ["--plan"]),
			"--output-format",
			"stream-json",
			...selection,
			...(nativeId ? ["--session", nativeId] : []),
			"-p",
			` ${text}`,
		],
		codex: [
			"exec",
			...(nativeId ? ["resume"] : []),
			"--json",
			"--skip-git-repo-check",
			"-c",
			'sandbox_mode="danger-full-access"',
			"--ignore-user-config",
			"--ignore-rules",
			...selection,
			...(nativeId ? [nativeId] : []),
			"-",
		],
	}[host.agent];
	// macOS 不允许 Codex 命令再叠加一层 Seatbelt，权限在宿主进程外统一收紧。
	if (process.platform !== "darwin") throw new Error("本机委派需要 macOS Seatbelt 隔离。");
	const records = dirname(dirname(cwd));
	const home = await realpath(homedir());
	const state = resolve(
		{
			claude: env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
			kimi: env.KIMI_CODE_HOME || join(home, ".kimi-code"),
			codex: env.CODEX_HOME || join(home, ".codex"),
			agy: join(home, ".gemini", "antigravity-cli"),
		}[host.agent],
	);
	let login: string | undefined;
	if (host.agent === "codex") {
		// 原 CODEX_HOME 可能是看板所有任务共用的会话存储。仅桥接当前登录，隔离历史和数据库。
		const isolated = join(dirname(cwd), "codex-home");
		await mkdir(isolated, { recursive: true, mode: 0o700 });
		login = await realpath(join(state, "auth.json")).catch(() => undefined);
		if (login) {
			const bridge = join(isolated, "auth.json");
			const existing = await readlink(bridge).catch(() => undefined);
			if (!existing) await symlink(login, bridge);
			else if (existing !== login) throw new Error("续接时 Codex 登录路径变化。");
		}
		env.CODEX_HOME = isolated;
	}
	// 保留原配置路径以复用 macOS 钥匙串的 OAuth 登录；Claude 只能读写本候选的转录目录。
	let projects: string | undefined;
	if (host.agent === "claude") {
		const root = join(state, "projects");
		await mkdir(root, { recursive: true, mode: 0o700 });
		projects = await realpath(root);
	}
	const scratch = await mkdtemp(join(dirname(cwd), "temp-"));
	env.TMPDIR = scratch;
	const literal = (path: string) => `(literal ${JSON.stringify(path)})`;
	const subpath = (path: string) => `(subpath ${JSON.stringify(path)})`;
	const writableState =
		host.agent === "codex" && env.CODEX_HOME ? env.CODEX_HOME : await realpath(state).catch(() => state);
	const protectedPaths = [
		".ssh",
		".aws",
		".gnupg",
		".netrc",
		".npmrc",
		".config/gh",
		".cline/kanban",
		".cline/kanban-quota-control-plane",
		".codex/sessions",
		".codex/archived_sessions",
		".claude/projects",
	]
		.map((name) => subpath(join(home, name)))
		.join(" ");
	const metadata = new Set([records, dirname(cwd)]);
	for (const path of [records, login, writableState]) {
		if (path) for (let part = dirname(path); part !== dirname(part); part = dirname(part)) metadata.add(part);
	}
	const policy = [
		"(version 1)(allow default)(deny file-write*)",
		`(allow file-write* (literal "/dev/null"))`,
		`(deny file-read* file-write* ${subpath(owner)} ${subpath(records)})`,
		`(deny file-read* file-write* ${protectedPaths})`,
		`(allow file-read-metadata ${[...metadata].map(literal).join(" ")})`,
		`(allow file-read* file-write* ${subpath(writableState)})`,
		projects
			? `(deny file-read* file-write* ${subpath(projects)})(allow file-read-metadata ${literal(projects)})(allow file-read* file-write* ${subpath(join(projects, encodeClaudeProjectDirectoryName(cwd)))})`
			: "",
		login ? `(allow file-read* ${literal(login)})` : "",
		`(deny file-read* file-write* ${subpath(owner)})`,
		`(allow file-read* file-write* ${subpath(scratch)})`,
		`(allow file-read* ${write ? "file-write* " : ""}${subpath(cwd)})`,
		promptPath ? `(deny file-write* ${literal(promptPath)})` : "",
	].join("");
	try {
		if (promptPath) await writeFile(promptPath, prompt, { flag: "wx", mode: 0o600 });
		const raw = await executeProcess(
			"/usr/bin/sandbox-exec",
			["-p", policy, executablePath, ...args],
			cwd,
			signal,
			host.agent === "codex" || host.agent === "claude" ? text : "",
			env,
			options.onNativeId
				? (line) => {
						if (options.onNativeId && /session_id|sessionId|thread_id|conversation_id/.test(line))
							observeSession(host.agent, line, options.onNativeId);
					}
				: undefined,
		);
		try {
			return parseHostReport(host.agent, raw);
		} catch (error) {
			throw Object.assign(error instanceof Error ? error : new Error(String(error)), { raw });
		}
	} catch (error) {
		// 非零退出或没有尾换行时，完整失败流仍可能给出了原生身份。
		if (options.onNativeId && error instanceof Error && "raw" in error && typeof error.raw === "string") {
			try {
				observeSession(host.agent, error.raw, options.onNativeId);
			} catch (identityError) {
				error.message += `；核实原生身份失败：${String(identityError)}`;
			}
		}
		throw error;
	} finally {
		if (promptPath) await rm(promptPath, { force: true });
		await rm(scratch, { recursive: true, force: true });
	}
}
