// node scripts/verify-managed-claude-hot-fork.mjs [--child-terminal] [--parallel]
// 先隔离整个 Node 进程（包括模块初始化读到的路径和 Hook 环境），不继承登录、真实任务身份和生产端口。
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
const flags = process.argv.slice(2);
assert(flags.every((x) => ["--parallel", "--child-terminal"].includes(x)));
const binary = realpathSync(
	process.env.KANBAN_CLAUDE_NATIVE_SESSION_TEST_BINARY ||
		execFileSync("/usr/bin/which", ["claude"], { encoding: "utf8" }).trim(),
);
const bundle = realpathSync(
	process.env.KANBAN_HOT_FORK_TEST_HOOK_BUNDLE ||
		fileURLToPath(new URL("../dist/kanban-agent-hook-cli.js", import.meta.url)),
);
const root = realpathSync(mkdtempSync("/tmp/kanban-claude-"));
try {
	const worker = spawnSync(
		process.execPath,
		["--import", "tsx", fileURLToPath(new URL("./hot-fork-claude-terminal.mjs", import.meta.url)), ...flags],
		{
			stdio: ["ignore", "inherit", "inherit"],
			env: {
				HOME: root,
				TMPDIR: root,
				PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin",
				LANG: "en_US.UTF-8",
				KANBAN_CLAUDE_NATIVE_SESSION_TEST_BINARY: binary,
				KANBAN_HOT_FORK_TEST_HOOK_BUNDLE: bundle,
				KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: root + "/ledger",
			},
		},
	);
	if (worker.error) throw worker.error;
	if (worker.status !== 0) process.exitCode = worker.status ?? 1;
} finally {
	rmSync(root, { recursive: true, force: true });
}
