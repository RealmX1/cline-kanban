# 怎样避免 Agent 用 LLM 轮次低效手动轮询？

**采纳范围（2026-12-19）**　适用于在本仓各类 Agent Harness 中等待长耗时测试、构建、代码评审或外部排他锁的场景。目标是将重复状态观察下沉为外部持久监督器或确定性程序化等待，仅在完成、报错、输出停滞或硬超时时交还模型分析判断。

## 查阅与评估

- hermes · 2026-12-19 · [Script-Only Cron Jobs，2d145120，第 1–49 行](https://github.com/NousResearch/hermes-agent/blob/2d145120b9b870875a5553f7bfc733bda118ccdc/apps/docs/content/en/guides/cron-script-only.md#L1-L49) 与 [Tools Reference，2d145120，第 213–214 行](https://github.com/NousResearch/hermes-agent/blob/2d145120b9b870875a5553f7bfc733bda118ccdc/apps/docs/content/en/reference/tools-reference.md#L213-L214)。`no-agent mode` 由纯脚本跑 watchdog、CI hook 与外部轮询，零 LLM 调用且无输出即静默；`terminal(background=true, notify_on_complete=true)` 在退出时自动通知，无需轮询，长界定作业的可选 `heartbeat=N` 也会跳过无新输出的空心跳。
- openrig · 2026-12-19 · [Workflow Runtime，08516bc7，第 45–83 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/architecture/workflow-runtime.md#L45-L83)、[Coordination Primitive，08516bc7，第 118–128 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/architecture/coordination-primitive.md#L118-L128) 与 [CLI Reference，08516bc7，第 610–632 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/cli-reference.md#L610-L632)。工作切换与 `wake-intent` 事务外盒原子暂存，并用一等 `waiting` 出口、`rig queue wait` 阻塞与 `rig queue clear-timer` 停止对长周期外部阻塞的无效重唤醒。
- matt · 2026-12-19 · [mattpocock/skills#1263](https://github.com/mattpocock/skills/issues/1263)（已关闭）。正文记录了协调 Agent 在事件已达时仍持续模型轮询并被自动续跑放大的故障，以及改用本地 watchdog 与 SQLite outbox 的案例；维护侧关闭意见明确了职责边界：回调、watchdog 与 outbox 属 harness/tooling 原语，纯指令层不能替代运行时机制，必须双层配合。
- orca · lauren · 2026-12-19 · [stablyai/orca#23259](https://github.com/stablyai/orca/issues/23259) 与 [cursor/plugins#1555](https://github.com/cursor/plugins/issues/1555)、[#948](https://github.com/cursor/plugins/issues/948)。三则故障共同提示：把等待下沉到确定性脚本或 `--wait` 命令后，仍必须具备失败退出、死流识别、停滞检测与超时上限，否则会从 LLM 忙等退化为脚本死等或 CPU 空转。
- anthropic · 2026-12-19 · [Claude Code Tools Reference（Monitor tool）](https://code.claude.com/docs/en/tools-reference.md) 与 [Scheduled Tasks](https://code.claude.com/docs/en/scheduled-tasks.md)。`Monitor` 以后台脚本或 WebSocket 事件流唤醒模型，静默期零 Token；文档同时点明每 ≥5 分钟定时唤醒会撞上 5 分钟 Prompt Cache TTL 过期导致长上下文反复重算，且 `claude --resume` 不会重启后台命令和 Monitor，说明跨重启长作业仍须外部持久监督器承接。
- aie · 2026-12-19 · 官方 MCP 检索命中 harness 主题线索，但二次取证遇服务 503，转录未核实，暂不作正文证据。

各来源在核心架构上高度收敛：**用确定性代码或运行时原语承担等待与状态探测，只在出现可行动状态变化或异常时唤醒 LLM**；同时不把单一 Harness 的私有工具名硬编码进通用规范。

## 落地

本仓已有跨重启持久命令监督能力（[task-owned-command-execution-and-result-delivery.md](../../task-owned-command-execution-and-result-delivery.md)），无需新造调度框架。按等待周期与 Harness 能力分为三层，并分别落在 [kanban-command-reference.md](../../agent-guidance/kanban-command-reference.md) 与 [AGENTS.md](../../../AGENTS.md)：

1. **跨重启 / 重型长作业**：优先使用 `kanban task command-execution` + `task park`，由独立持久监督进程接管，仅在 `agent_review_ready` 或 `agent_judgment_required` 交回结果。
2. **会话内中长程命令 / 外部锁等待**：下沉为单次确定性程序化 watcher，禁止用反复短超时 `poll` 或定时 `schedule` 空转唤醒模型：
   - Codex：在单次 `exec`（高 `yield_time_ms`）内用确定性循环轮询退出码与日志。
   - Antigravity CLI：启动轻量后台 watcher（`run_command` 异步运行），借原生后台任务完成通知零 Token 唤醒，不用 `schedule` 定时器反复自查。
   - Claude Code：使用 `Monitor` 工具或后台命令完成通知，优先事件推送而非固定间隔 `/loop`。
3. **确定性 watcher 的 4 个必备退出条件**：① 正常完成或目标锁释放；② 日志/输出匹配明确失败签名（如 `FAIL`、`×`、`error TS`、`ERROR:`）；③ 进程失活或输出文件 mtime 超过停滞阈值；④ 硬超时兜底。满足其一才交还模型判断。

## 验证

2026-12-19，针对本仓运行中会话开展了现场排查与切换观察：识别出多起 Codex 1–5 分钟手动 `poll` 循环及一起 Antigravity 连续 12 次定时唤醒案例（仅定时发起步即消耗约 379 万 cache_read tokens）；对照切换为单次长超时程序化循环与后台完成通知后，等待期不再产生重复 LLM 轮询轮次。长期 Token 与耗时下降幅度仍待跨任务基线对照统计。
