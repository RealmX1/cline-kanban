# 怎样避免 Agent 用 LLM 轮次低效手动轮询？

**采纳范围（2026-12-19）**　适用于在本仓各类 Agent Harness 中等待长耗时测试、构建、代码评审或外部排他锁的场景。目标是将重复状态观察下沉为外部持久监督器或确定性程序化等待，仅在完成、报错、输出停滞或硬超时时交还模型分析判断。

## 查阅与评估

- hermes · 2026-12-19 · [Script-Only Cron Jobs，2d145120，第 1–49 行](https://github.com/NousResearch/hermes-agent/blob/2d145120b9b870875a5553f7bfc733bda118ccdc/apps/docs/content/en/guides/cron-script-only.md#L1-L49) 与 [Tools Reference，2d145120，第 213–214 行](https://github.com/NousResearch/hermes-agent/blob/2d145120b9b870875a5553f7bfc733bda118ccdc/apps/docs/content/en/reference/tools-reference.md#L213-L214)。`no-agent mode` 由纯脚本跑 watchdog、CI hook 与外部轮询，零 LLM 调用且无输出即静默；`terminal(background=true, notify_on_complete=true)` 在退出时自动通知，无需轮询，长界定作业的可选 `heartbeat=N` 也会跳过无新输出的空心跳。
- openrig · 2026-12-19 · [Workflow Runtime，08516bc7，第 45–83 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/architecture/workflow-runtime.md#L45-L83)、[Coordination Primitive，08516bc7，第 118–128 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/architecture/coordination-primitive.md#L118-L128) 与 [CLI Reference，08516bc7，第 610–632 行](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/cli-reference.md#L610-L632)。工作切换与 `wake-intent` 事务外盒原子暂存，并用一等 `waiting` 出口、`rig queue wait` 阻塞与 `rig queue clear-timer` 停止对长周期外部阻塞的无效重唤醒。
- matt · 2026-12-19 · [mattpocock/skills#1263](https://github.com/mattpocock/skills/issues/1263)（已关闭）。正文记录了协调 Agent 在事件已达时仍持续模型轮询并被自动续跑放大的故障，以及改用本地 watchdog 与 SQLite outbox 的案例；关闭评论（注明由 AI 分诊生成）说明回调、watchdog 与 outbox 属 harness 与工具层机制，适合放在改编副本或 `AGENTS.md`，不写入 harness 无关的通用 skill 文本。由此本仓采取「运行时原语 + 指引文档」双层落地。
- orca · 2026-12-19 · [stablyai/orca#23259](https://github.com/stablyai/orca/issues/23259) 记录了 `check --wait` 在 Windows MSYS2 管道 keepalive 下触发 100% CPU 忙等；另参考 Cursor 官方插件修复 PR [cursor/plugins#1555](https://github.com/cursor/plugins/pull/1555)（statechart 失败启动后停止轮询）与 [#948](https://github.com/cursor/plugins/pull/948)（Orchestrate 插件在 watchdog 拿到结果后不再等死 SSE 流，注：不属于 Lauren Tan 署名的 pstack）。这些工程案例共同说明确定性等待本身也须防忙等、死流与无上限等待。
- anthropic · 2026-12-19（缓存 TTL 节于 2026-12-20 补核） · [Claude Code Tools Reference（Monitor tool）](https://code.claude.com/docs/en/tools-reference.md)、[Scheduled Tasks](https://code.claude.com/docs/en/scheduled-tasks.md) 与 [Prompt Caching（Which TTL each request gets）](https://code.claude.com/docs/en/prompt-caching.md#which-ttl-each-request-gets)。`Monitor` 以后台脚本或 WebSocket 事件流唤醒模型，静默期零 Token（默认 5 分钟、最长 30 分钟 deadline）；Scheduled Tasks 说明在适用 5 分钟 Prompt Cache TTL 的情形下，恰好隔 5 分钟运行会撞上缓存过期（故 `*/5` 提前 15 秒触发），而订阅主会话默认采用 1 小时 TTL；此外 `claude --resume` 不会重启后台命令和 Monitor，说明跨重启长作业仍须外部持久监督器承接。
- aie · 2026-12-19 · 官方 MCP 检索命中 harness 主题线索，但二次取证遇服务 503，转录未核实，暂不作正文证据。

各来源在核心架构上高度收敛：**用确定性代码或运行时原语承担等待与状态探测，只在出现可行动状态变化或异常时唤醒 LLM**；同时不把单一 Harness 的私有工具名硬编码进通用规范。

## 落地

本仓已有跨重启持久命令监督能力（[task-owned-command-execution-and-result-delivery.md](../../task-owned-command-execution-and-result-delivery.md)），无需新造调度框架。按等待周期与 Harness 能力分为三层，并分别落在 [kanban-command-reference.md](../../agent-guidance/kanban-command-reference.md) 与 [AGENTS.md](../../../AGENTS.md)：

1. **跨重启 / 重型长作业**：优先使用 `kanban task command-execution`，启动时会自动登记带执行归属的等待并由独立持久监督进程接管，仅在 `agent_review_ready` 或 `agent_judgment_required` 交回结果。**切勿**在托管命令启动后再手动调用 `task park`，否则额外的无归属等待会阻断结果回递；`task park` 仅用于非 `command-execution` 托管的通用后台作业。
2. **会话内中长程命令 / 外部锁等待**：下沉为单次确定性程序化 watcher，禁止用反复短超时 `poll` 或定时 `schedule` 空转唤醒模型：
   - Codex：在单次 `exec`（高 `yield_time_ms`）内用确定性循环轮询退出码与日志。
   - Antigravity CLI：启动轻量后台 watcher（`run_command` 异步运行），借原生后台任务完成通知零 Token 唤醒，不用 `schedule` 定时器反复自查。
   - Claude Code：使用 `Monitor` 工具（注意默认 5 分钟、最长 30 分钟时限，长作业须显式配置）或后台命令完成通知，优先事件推送而非固定间隔 `/loop`。
3. **确定性 watcher 的循环节拍与 4 个退出条件**：循环内须带合理休眠间隔（如 15–60 秒，严禁 0ms CPU 忙等），并在满足以下任一退出条件时交还模型判断：① 正常完成或目标锁释放；② 日志/输出匹配明确失败签名（如 `FAIL`、`×`、`error TS`、`ERROR:`）；③ 进程失活或输出文件 mtime 超过停滞阈值；④ 硬超时兜底。

## 验证

2026-12-19 至 2026-12-20，对本仓运行中会话开展了现场排查与跟进观察：
- 发现多起 Codex 1–5 分钟手动 `poll` 循环，以及一起 Antigravity 连续 12 次定时 `schedule` 唤醒（仅发起步累计读入约 379 万 cache_read tokens，属于重复上下文读取开销，不能单独等同于缓存过期重算）。
- 实测经 CLI `task message` 向运行中的 Codex 单回合发送纠偏提示会因提示符未就绪在 60 秒后以 `terminal_prompt_readiness_timeout` 结算（`actualSendAttemptCount: 0`），说明程序化消息无法打断已陷入回合内循环的 Codex 会话，须靠事前规范预防或交互终端人工 steer。
- 人工 steer 的对照会话、锁释放后自行切到后台命令的会话，以及规则落地后新开的多个长等待会话，均已采用单次长超时程序化等待或后台完成通知；长期 Token 与耗时下降幅度仍待跨任务基线对照统计。
