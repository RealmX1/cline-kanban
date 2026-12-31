/**
 * Starts both the runtime server and Vite web UI dev server on an
 * automatically-selected free port. Use via `npm run dev:full` or the
 * VS Code "Dev (Full Stack)" launch config.
 */
import { createServer, connect } from "node:net";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { assertInstallDirectories } from "./worktree-write-paths.mjs";

const isWindows = process.platform === "win32";

async function ensureDependenciesInstalled() {
	const lockIndicator = join(process.cwd(), "node_modules", ".package-lock.json");
	try {
		await access(lockIndicator);
		return;
	} catch {
		// node_modules is missing; fall through to install below.
	}
	assertInstallDirectories(process.cwd(), [".", "web-ui"]);
	console.warn("node_modules not installed in this worktree. Running npm ci...");
	for (const args of [["ci"], ["--prefix", "web-ui", "ci"]]) {
		const result = spawnSync("npm", args, { stdio: "inherit", shell: isWindows });
		if (result.status !== 0) {
			process.exit(result.status ?? 1);
		}
	}
}

// Must run before importing any third-party modules so a fresh worktree with
// an empty node_modules can bootstrap itself using only node: built-ins.
await ensureDependenciesInstalled();

// Deferred until after ensureDependenciesInstalled so these resolve against
// the freshly-installed node_modules. Static top-level imports would be
// resolved before any code runs and fail with ERR_MODULE_NOT_FOUND.
const { default: treeKill } = await import("tree-kill");
const { default: open } = await import("open");

function findPort(start, reserved = new Set()) {
	if (reserved.has(start)) {
		return findPort(start + 1, reserved);
	}
	return new Promise((resolve) => {
		const srv = createServer();
		srv.listen(start, "127.0.0.1", () => {
			srv.close(() => resolve(start));
		});
		srv.on("error", () => resolve(findPort(start + 1, reserved)));
	});
}

function waitForPort(port, timeout = 15000) {
	const start = Date.now();
	return new Promise((resolve, reject) => {
		function attempt() {
			const sock = connect(port, "127.0.0.1");
			sock.on("connect", () => {
				sock.destroy();
				resolve();
			});
			sock.on("error", () => {
				if (Date.now() - start > timeout) {
					reject(new Error(`Runtime did not start within ${timeout}ms`));
				} else {
					setTimeout(attempt, 200);
				}
			});
		}
		attempt();
	});
}

const runtimePort = await findPort(3484);
const webUiPort = await findPort(4173, new Set([runtimePort]));
// 工作单元间关系账本只追加，dev 代码写进真实账本后不可逆（dd2db §R3 Y-PHASE-10）。dev:full 默认把账本存储根
// 指向隔离目录；只有显式带 --share-real-inter-work-unit-relation-ledger 才写真实账本。看板状态保持现有的共享行为。
const SHARE_REAL_INTER_WORK_UNIT_RELATION_LEDGER_FLAG = "--share-real-inter-work-unit-relation-ledger";
const shouldShareRealInterWorkUnitRelationLedger = process.argv.includes(SHARE_REAL_INTER_WORK_UNIT_RELATION_LEDGER_FLAG);
const passthroughRuntimeCliArgs = process.argv.slice(2).filter((arg) => arg !== SHARE_REAL_INTER_WORK_UNIT_RELATION_LEDGER_FLAG);
const runtimeCliArgs = ["--port", String(runtimePort), "--no-open", ...passthroughRuntimeCliArgs];
const isolatedDevFullInterWorkUnitRelationLedgerStorageRoot = join(
	homedir(),
	".cline",
	"kanban-dev-full-isolated-inter-work-unit-relation-ledger",
);

// 任务告警与失败档案：dev 代码产生的告警不混进真实档案（档案可删，但混进去会误导排查）。
const isolatedDevFullTaskIncidentEventArchiveRoot = join(
	homedir(),
	".cline",
	"kanban-dev-full-isolated-task-incident-event-archive",
);

// 派出工作的监控：存储只能有一个写者，dev 运行时不与正式实例共用同一份条目、成绩单与心跳。
const isolatedDevFullDispatchedWorkMonitoringRoot = join(
	homedir(),
	".cline",
	"kanban-dev-full-isolated-dispatched-work-monitoring",
);

// 运行时 stderr 镜像：dev 运行时的日志不混进正式目录，也不与正式实例共用同一份保留预算。
const isolatedDevFullRuntimeProcessLogRoot = join(homedir(), ".cline", "kanban-dev-full-isolated-runtime-process-logs");
// 本机 Claude 账号用量监测：dev:full 默认关闭且隔离存储目录，避免与正式运行实例争抢同一 SQLite 或在 tsx watch 重载时反复拉起探针。
const isolatedDevFullClaudeUsageMonitorRoot = join(homedir(), ".cline", "kanban-dev-full-isolated-claude-usage-monitor");

console.log(`\n  Runtime port: ${runtimePort}`);
console.log(`  Web UI:       http://127.0.0.1:${webUiPort}\n`);

const env = {
	NODE_ENV: "development",
	...process.env,
	KANBAN_RUNTIME_PORT: String(runtimePort),
	KANBAN_DISABLE_USER_INTENT_BACKUP: "1",
 KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT: process.env.KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT ?? join(homedir(), ".cline", "kanban-dev-full-isolated-user-intent-records"),
	KANBAN_WEB_UI_PORT: String(webUiPort),
	...(shouldShareRealInterWorkUnitRelationLedger
		? {}
		: { KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: isolatedDevFullInterWorkUnitRelationLedgerStorageRoot }),
	KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT:
		process.env.KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT ?? isolatedDevFullTaskIncidentEventArchiveRoot,
	KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR:
		process.env.KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR ?? isolatedDevFullRuntimeProcessLogRoot,
	KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT:
		process.env.KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT ?? isolatedDevFullDispatchedWorkMonitoringRoot,
	KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED:
		process.env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED ?? "1",
	KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT:
		process.env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_STORAGE_ROOT ?? isolatedDevFullClaudeUsageMonitorRoot,
};
console.log(
	shouldShareRealInterWorkUnitRelationLedger
		? "  Relation ledger: SHARED with the real ledger (explicit flag)\n"
		: `  Relation ledger: isolated at ${isolatedDevFullInterWorkUnitRelationLedgerStorageRoot}\n`,
);

const tsxBin = isWindows ? "node_modules/.bin/tsx.cmd" : "node_modules/.bin/tsx";
const runtime = spawn(tsxBin, ["watch", "src/cli.ts", ...runtimeCliArgs], {
	env,
	stdio: "inherit",
});

let vite;
let exiting = false;

function cleanup(exitCode = 0) {
	if (exiting) return;
	exiting = true;
	if (runtime.pid) treeKill(runtime.pid);
	if (vite?.pid) treeKill(vite.pid);
	process.exit(exitCode);
}

process.on("SIGTERM", () => cleanup(0));
process.on("SIGINT", () => cleanup(0));
runtime.on("exit", () => cleanup(1));

// Wait for runtime to accept connections before starting Vite
try {
	await waitForPort(runtimePort);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`Failed to start runtime: ${message}`);
	cleanup(1);
}

vite = spawn("npm", ["run", "web:dev"], {
	env,
	stdio: "inherit",
	shell: isWindows,
});

vite.on("exit", () => cleanup(1));

// Auto-open browser after a short delay for Vite to start
setTimeout(() => {
	open(`http://127.0.0.1:${webUiPort}`);
}, 2000);
