import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// 逐项解析 PATH，跳过相对路径与包装器。只有通过签名检查后才能运行 --version。
export async function resolveClaudeNativeCli(env: NodeJS.ProcessEnv) {
	const directories = (env.PATH ?? "").split(delimiter).filter(isAbsolute);
	directories.push(join(homedir(), ".local", "bin"));
	const checked = new Set<string>();
	for (const dir of new Set(directories)) {
		try {
			const binary = await realpath(join(dir, "claude"));
			if (checked.has(binary)) continue;
			checked.add(binary);
			await run(
				"/usr/bin/codesign",
				[
					"--verify",
					"--strict",
					'-R=anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW"',
					binary,
				],
				{ timeout: 8000 },
			);
			const { stdout } = await run(binary, ["--version"], { env, cwd: homedir(), timeout: 8000 });
			const version = /^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(stdout.trim())?.[1];
			if (!version) continue;
			const [major, minor, patch] = version.split(".").map(Number);
			if (major < 2 || (major === 2 && (minor < 1 || (minor === 1 && patch < 331)))) continue;
			return { binary, version };
		} catch {
			// 未安装、签名不匹配或探测失败，不执行该候选。
		}
	}
	throw new Error("请安装 macOS 官方 Claude Code 2.1.331 或更高版本，或选择终端。");
}
