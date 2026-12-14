# 本机 Claude Code 账号非预期 Usage 增长监测系统

本文档记录 `cline-kanban` 运行时内置的宿主机级 Claude Code 账号用量异常监测系统（`src/claude-account-usage-monitor/`）的架构边界、采集/归因策略、数据持久化与操作入口。

## 目标与范围

- **核心问题**：监测本机登录的 Claude Code 账号是否在本机未进行 Claude Code 活跃任务的情况下出现 `five_hour` / `seven_day` usage 增长，及时告警并留存可审计证据。
- **宿主机级生命周期**：随 `cline-kanban` 本地运行时常驻，不绑定单个项目或任务；跨实例入站白名单中标记为仅本机可见（`localOnly`，不经 peer 实例转发）。
- **默认策略**：默认开启，标准轮询间隔 5 分钟；测试与 `dev:full` 隔离运行时默认关闭自动探测（可通过环境变量显式覆盖）。

## 架构与模块划分

目录：`src/claude-account-usage-monitor/`

| 模块 | 职责 |
| --- | --- |
| `claude-account-usage-probe.ts` | 常驻独立 PTY 探测进程（隔离 `cwd`，`claude --safe-mode --no-chrome`），自动处理工作区信任提示，通过 `/usage` 与 `←`/`→` 切页触发原生用量刷新，优先读取 `~/.claude.json` 的 `cachedUsageUtilization`（0.1% 精度），并以 `@xterm/headless` 屏幕解析兜底 |
| `claude-usage-pty-screen-parser.ts` | 解析 Claude Code `/usage` 面板、工作区信任提示及加载/错误态 |
| `claude-local-activity-attribution.ts` | 三层本机活跃归因：① 运行时内活跃 Claude 会话、② 本机进程表与活跃子任务（显式排除自身探测进程）、③ `~/.claude/projects` JSONL 转录修改时间戳；区分活跃工作（`active`）与空闲交互壳（`idle`） |
| `claude-account-usage-monitor-store.ts` | SQLite WAL 持久存储（样本、异常事件、设置与确认态），落盘于 `<runtimeHome>/claude-account-usage-monitor.sqlite` |
| `claude-account-usage-monitor-service.ts` | 轮询调度、退避、阈值判定（`five_hour` / `seven_day` 增长、Reset/Rollover 过滤、回查宽限窗口）与状态快照汇总 |
| `claude-account-usage-monitor-runtime-controller.ts` | 运行时集成、启动/停机生命周期与通过 `runtime-state-hub` 广播实时摘要 |
| `claude-account-usage-monitor-bootstrap.ts` | 启动参数解析与环境开关判定 |

## 契约与入口

- **tRPC 契约**（`src/core/api-contract.ts` / `src/trpc/app-router.ts`）：
  - `claudeAccountUsageMonitor.getSnapshot`
  - `claudeAccountUsageMonitor.getHistory`
  - `claudeAccountUsageMonitor.updateSettings`
  - `claudeAccountUsageMonitor.triggerProbeNow`
  - `claudeAccountUsageMonitor.acknowledgeEvent`
  - `claudeAccountUsageMonitor.acknowledgeAllEvents`
- **CLI**（`src/commands/claude-usage-monitor.ts`）：
  - `kanban claude-usage-monitor status`
  - `kanban claude-usage-monitor probe`
  - `kanban claude-usage-monitor history [--limit <n>]`
  - `kanban claude-usage-monitor config [--enabled <bool>] [--poll-interval-ms <ms>] ...`
  - `kanban claude-usage-monitor ack [--event-id <id> | --all]`
- **Web UI**（`web-ui/src/components/claude-account-usage-monitor/`）：
  - 顶栏常驻状态 pill（`data-testid="claude-account-usage-monitor-status"`）与未确认异常角标；
  - 点击打开详情弹窗，展示 5h / 7d 实时用量、最近采样历史、活跃归因上下文、立即探测、启用/参数设置及异常确认操作。

## 排障与测试要点

- 探测进程严格自我排除：归因器通过探测 PID 树排除常驻探针本身，避免把探针误判为本机活跃 Claude 任务。
- 宿主机集成测试要求 `tmux` 在服务 `PATH` 中可用（例如 `~/.local/bin/tmux`）。
- 单元测试覆盖：`test/runtime/claude-account-usage-monitor-*.test.ts` 与 `web-ui/src/components/claude-account-usage-monitor/claude-account-usage-monitor-dialog.test.tsx`。
