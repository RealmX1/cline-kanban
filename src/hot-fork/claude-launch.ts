import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { getCaseInsensitiveEnvValue, resolveExecutableFromPath, verifyExecutableFile } from "../core/launch-executable";
import { CLAUDE_CLI_VALUE_OPTIONS, CLAUDE_CLI_VARIADIC_VALUE_OPTIONS } from "../terminal/claude-cli-options";

interface LaunchContext {
	cwd: string;
	env: NodeJS.ProcessEnv;
}

// 只用本次 PTY 实际收到的 PATH 和 cwd，不在查询时回退到服务器进程环境。
function locate(binary: string, context?: LaunchContext) {
	if (isAbsolute(binary)) return verifyExecutableFile(binary, process.platform, false);
	if (!context || !binary || !isAbsolute(context.cwd)) return Promise.resolve(null);
	return binary.includes("/") || binary.includes("\\")
		? verifyExecutableFile(resolve(context.cwd, binary), process.platform, false)
		: resolveExecutableFromPath(binary, context.env, context.cwd, process.platform);
}

// 只复制路径查找真正需要的两个环境字段。用同一输入复核顺序与真实文件，不能重新读全局 PATH。
function bindLocator(binary: string, context?: LaunchContext) {
	const value = (name: string) =>
		context && (process.platform === "win32" ? getCaseInsensitiveEnvValue(context.env, name) : context.env[name]);
	const paths = context ? { cwd: context.cwd, env: { PATH: value("PATH"), PATHEXT: value("PATHEXT") } } : undefined;
	return () => locate(binary, paths);
}

// 仅留在本次活进程上，不写 summary、用户提示、原始 argv 或环境。启动参数不代表后续生效的权限。
export function captureClaudeTaskLaunch(binary: string, options: readonly string[], context?: LaunchContext) {
	const modes: string[] = [];
	const toolArguments: string[] = [];
	for (let i = 0; i < options.length; i++) {
		const arg = options[i];
		if (arg === "--") break;
		const name = arg.split("=", 1)[0];
		const inline = arg !== name;
		if (arg === "--dangerously-skip-permissions") modes.push("bypassPermissions");
		else if (arg === "--strict-mcp-config") toolArguments.push(arg);
		else if (CLAUDE_CLI_VALUE_OPTIONS.has(name) || name === "-m" || name === "--session-id") {
			const value = inline ? arg.slice(name.length + 1) : options[++i];
			if (name === "--permission-mode") modes.push(value ?? "unknown");
			if (["--plugin-dir", "--plugin-url", "--settings", "--setting-sources", "--agent", "--agents"].includes(name))
				toolArguments.push(name, value ?? "");
		} else if (
			[
				"--resume",
				"-r",
				"--from-pr",
				"--teleport",
				"--cloud",
				"--debug",
				"-d",
				"--prompt-suggestions",
				"--remote-control",
				"--worktree",
				"-w",
			].includes(name)
		) {
			if (!inline && options[i + 1] && !options[i + 1].startsWith("-")) i++;
		} else if (CLAUDE_CLI_VARIADIC_VALUE_OPTIONS.has(name)) {
			const tracked = name !== "--file";
			if (tracked) toolArguments.push(arg);
			if (!inline)
				while (i + 1 < options.length && !options[i + 1].startsWith("-")) {
					i++;
					if (tracked) toolArguments.push(options[i]);
				}
		}
	}
	const requestedMode = !modes.length
		? "default"
		: modes.length === 1 &&
				["plan", "acceptEdits", "bypassPermissions", "default", "auto", "dontAsk"].includes(modes[0])
			? modes[0]
			: "unknown";
	const recheck = bindLocator(binary, context);
	return Object.freeze({
		binary,
		executable: recheck(),
		recheck,
		requestedMode,
		toolOptionsDigest: createHash("sha256").update(JSON.stringify(toolArguments)).digest("hex"),
	});
}
