#!/bin/bash
set -euo pipefail
# 仅在用户主动安装时复制。独立副本不依赖任务工作树或 Kanban 正在运行。
label=local.kanban.dispatched-work-watchdog
dir="$HOME/Library/Application Support/KanbanWatchdog"
plist="$HOME/Library/LaunchAgents/$label.plist"
node_bin="$(node -p 'process.execPath')"
"$node_bin" - <<'NODE'
const { realpathSync } = require("node:fs");
const { userInfo } = require("node:os");
if (
	process.env.KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT?.trim() ||
	process.env.KANBAN_DISPATCHED_WORK_MONITORING_DISABLED?.trim() === "1" ||
	!process.env.HOME ||
	realpathSync(process.env.HOME) !== realpathSync(userInfo().homedir)
) throw new Error("监控已停用或处于隔离环境，不能安装正式实例心跳检查。");
NODE
mkdir -p "$HOME/Library/LaunchAgents" "$dir"
install -m 700 "$(dirname "$0")/dispatched-work-watchdog.mjs" "$dir/check.mjs"
"$node_bin" - "$label" "$dir/check.mjs" <<'NODE' | /usr/bin/plutil -convert xml1 -o "$plist" -
const [, ,Label,script]=process.argv;
process.stdout.write(JSON.stringify({Label,ProgramArguments:[process.execPath,script],StartInterval:60,RunAtLoad:true}));
NODE
/usr/bin/plutil -lint "$plist"
domain="gui/$(id -u)"
if launchctl print "$domain/$label" >/dev/null 2>&1; then
 launchctl bootout "$domain/$label"
fi
launchctl bootstrap "$domain" "$plist"
