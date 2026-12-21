#!/usr/bin/env node
// LaunchAgent 每分钟调用。唯一的运行时输入是正式实例心跳。这里不加载看板代码。
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const minute = 60_000;
const grace = 5 * minute;

export function inspectHeartbeat(beat, previous, now) {
	const validTime = (at) => Number.isFinite(at) && at >= 0 && at <= now + 30_000;
	const fresh = beat?.formatVersion === 1 && validTime(beat.lastTickAt) && now - beat.lastTickAt <= 3 * minute;
	const resumed = !validTime(previous?.checkedAt) || now - previous.checkedAt > 150_000 || now < previous.checkedAt;
	const graceUntil =
		resumed || !Number.isFinite(previous.graceUntil) || previous.graceUntil > previous.checkedAt + grace
			? now + grace
			: previous.graceUntil;
	const stopped = beat?.formatVersion === 1 && validTime(beat.gracefullyStoppedAt) ? beat.gracefullyStoppedAt : null;
	const stale = !fresh && now >= graceUntil && (stopped === null || now - stopped >= 10 * minute);
	const lastAlert = validTime(previous?.alertedAt) ? previous.alertedAt : null;
	const alert = stale && (lastAlert === null || now - lastAlert >= 60 * minute);
	return { alert, checkedAt: now, graceUntil, alertedAt: fresh ? null : alert ? now : lastAlert };
}

function read(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

export function readOfficialHeartbeat(home) {
	try {
		// 允许 HOME 或 .cline 经软链迁移，监控目录与心跳自身不能被重定向到隔离实例。
		const heartbeat = join(realpathSync(join(home, ".cline")), "kanban/dispatched-work-monitoring/heartbeat.json");
		return realpathSync(heartbeat) === heartbeat ? read(heartbeat) : null;
	} catch {
		return null;
	}
}

function main() {
	const home = userInfo().homedir;
	if (
		process.env.KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT?.trim() ||
		process.env.KANBAN_DISPATCHED_WORK_MONITORING_DISABLED?.trim() === "1" ||
		!process.env.HOME ||
		realpathSync(process.env.HOME) !== realpathSync(home)
	) return;
	const dir = join(home, "Library/Application Support/KanbanWatchdog");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "last-check.json");
	const result = inspectHeartbeat(readOfficialHeartbeat(home), read(path), Date.now());
	const text = "正式实例的工作监控心跳已过期或缺失，请检查运行时。";
	if (result.alert) {
		try {
			execFileSync("/bin/launchctl", ["print", "gui/" + process.getuid()], { stdio: "ignore", timeout: 3000 });
			execFileSync(
				"/usr/bin/osascript",
				["-e", `display notification "${text}" with title "Kanban 工作监控"`],
				{ stdio: "ignore", timeout: 5000 },
			);
		} catch {
			writeFileSync(join(dir, "last-warning.txt"), new Date().toISOString() + " " + text + "\n", { mode: 0o600 });
		}
	}
	writeFileSync(path + ".tmp", JSON.stringify(result), { mode: 0o600 });
	renameSync(path + ".tmp", path);
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
