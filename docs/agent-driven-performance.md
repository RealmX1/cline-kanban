# 用 Agent 调查看板性能

## 从一次只读查询开始

本机运行时继续写现有诊断日志。查询离线工作，只读取有关通道，按 UTC 日跳过过早分段。现存分段可跨午夜延迟写入，仍按记录时间精确过滤。短时间查询仍会读对应整日和旧布局的文件。回放额外检查次日分段以覆盖跨午夜写入，延迟超过一天可能漏记。不要把这个命令放进高频轮询。

```sh
kanban diagnostics performance --since 6h --compare --json
kanban diagnostics performance --since 7d --group-by workload
kanban diagnostics performance explain --metric event-loop-delay --since 1h
kanban diagnostics performance overhead --since 24h
```

用 `--until 2026-12-31T10:30:00Z` 固定右端点。当前窗口左闭右开，比较窗口紧邻且等长。输出按 PID 和启动时间划分，进程重启后用独立窗口复查。时间来自日志入队，长操作算在结束窗口。缺口可能来自暂停、关停、过期、不支持或写入失败。检查 coverage 的首末时间和数量、unbound、invalid 及 queryCost 中的坏行、不可读文件。目录不存在和无法枚举都可能显示为空。

`workload` 取同代最近一次有进程的存活会话数，分为 idle、1-5、6-15、16+，超过六分钟或缺证时归 unknown。CPU 使用相邻同档采样增量，只比较同一查询窗口内不超过六分钟的间隔。idle 只代表没有这类会话。机器、代码、工作树规模、输出强度、后台作业及可见页面仍须另核。

## 指标与可检验的假设

| 入口 | 判断依据与局限 | 实验 |
|---|---|---|
| event-loop-delay | 30 秒窗口的 p99 中位数、出现至少一次秒级延迟的窗口数。采样分辨率 20ms | 固定前台到达率，分别改变 Git 文件变化率和历史增量。对照后台排队与真实输入等待 |
| runtime | 进程 CPU 按单核折算，RSS 为采样峰值。Git 增量限具备计数的直接异步派生 | 比较每次成功操作的 CPU 秒、Git 次数，增加历史长度，观察长跑资源是否回落 |
| broadcast | v2 候选字节、逐连接提交字节及计量耗时，按实际分钟折算。多 hub 混杂时剔除相应汇总 | 比较 0、1、4 个浏览器。用 network-usage 分层核对，三层流量不可相加 |
| collection | 今日进展会话与统计状态逻辑读取字节，分别看历史回填与稳态 | 固定新增记录量，比较每条有效记录的读取量，并核对游标及持久事实 |
| delivery | 托管投递从持久登记到首次确认或失败回执，含等待，排除取消和历史补证。使用墙钟，回拨产生的负值计缺测。Codex 从 turn/start 至接受回执、首个有效消息、回合完成，以及原生工具时长 | 比较冷启动、恢复、重播和重试。首条正文不含推理，耗时在回合完成时归账，中断、失败各自分桶，仅有正文且成功完成的回合计首消息。未完成回合有幸存者偏差 |
| overhead | journal 成功写入的 UTF-8 字节及行数、排队峰值和最长等候、写链错误。Hook 为发起 ingest 前的进程存活时长 | 同版本开关计量。查询成本包括解析聚合，不含 CLI 启动和最终输出。另用系统计数观察查询进程 |

每个进程的事件循环日志附加同窗口汇总。诊断写入统计含前一窗口的诊断记录，写链错误也可能来自留存清理。跨窗口排队在出队时记账。新建进程时设 `KANBAN_PERFORMANCE_WINDOWS=0` 可关闭新增运行时汇总，已有事件循环采样继续工作。无常驻模型、额外服务或外部上报。

延迟分桶的 p95 是上界，溢出桶取实测最大值。每次原生回合最多跟踪 1024 个不同工具项，接受前暂存最多四个候选回合。原生工具与 Hook 属于两条来源，禁止相加。资源报告中的工具总时长仅累计有测量的终态，计时覆盖由 timedToolCallCount 给出。全缺测返回 null，真实零保留。逐请求 Token 参考[今日进展](daily-work-progress-statistics.md)，估算费用与账单分开。

在前台页面通过 DevTools 或 Playwright 执行 `window.readKanbanPerformance()`。只返回本页面内存中的固定桶、错误计数和最大值。initialSnapshot 从连接尝试到首份快照提交后的 React effect，重连用 reconnectSnapshot。tRPC 操作覆盖发送对话、终端输入请求、停止、工作区快照查询、任务 ID 分配、建卡提交、批量落卡和状态查询，从发起到结果或错误，包含 nonce 恢复，失败单独按 `.failed` 统计。中途切后台丢弃。

### 分辨打字延迟与建卡等待

- 对前台挂载的终端，`terminal.inputToNextOutput` 从 xterm 键盘事件计到下一帧可见实时输出，同一帧前连续按键只计一次。回车、卸载、恢复和超过 30 秒的静默使该样本失效，鼠标、焦点和协议应答不启动计量。后台进度也可能先到，不能据此断言按键已回显。`terminal.outputToParsed` 从实时帧入队计到 xterm 写回调，含排队，不含显示器绘制或 ACK 回程。后者偏高时核对同窗服务端 `output-backpressure` 的原因与暂停时长。只有带标记的隔离输入才能匹配具体回显，见[远程终端实验](remote-terminal-response-implementation-and-validation.md)。
- 建卡的 `taskEditorCreation.submit` 只量受理请求，`taskEditorCreation.getStatus` 每次查询独立计时。启动诊断中的 `persist_editor_task_card` 量实际保存调用，`resolve_editor_task_identity` 量每次尝试的初次身份与看板读取。新工作树的 `resolve_worktree_base`、`wait_for_worktree_setup_lock` 和 `add_task_worktree` 分别量基准刷新、进锁前等待、检出，与锁路径定位、过期注册清理、工作树初始化等子阶段均包含在 `ensure_task_worktree` 内。失败阶段记 `phase_failed`。命中已有工作树或提前失败可能无子阶段。提交终态时间还可能包含关系保存和启动后的复核。

## 持续调查与历史复验

[调查技能](../.codex/skills/kanban-performance-investigation/SKILL.md)提供脚本和执行步骤。查询时自动产生候选。默认三次秒级延迟窗口、三个后台 Git 排队达五秒的窗口、一次写链错误均值得检查。相邻段各有至少二十个窗口时，若窗口 p99 中位数超过前段的 1.2 倍再加 10ms，标记变化。门槛用于筛选，仍须排除流量组合变化和测量缺口。无告警时还要主动检查单位工作成本和重复劳动。

历史复查只比较绝对信号，来源缺测列为 unknown。扫描警告无法准确归属时保留可计算的描述性差值，但标记 comparable 为 false。

用既有[高负载隔离夹具](high-load-workspace-read-and-hook-lifecycle-event-recovery.md#git-探测与观测)冻结基线和候选版本，按项目数、连接数、输出、Git 和历史变化做五对交替对照。原有批次循环是闭环，测容量时另用独立到达时钟记录计划、实际发起、丢弃、完成与积压。延长稳态到覆盖后台周期和排队尾部。在夹具中设置 KANBAN_HIGH_LOAD_ARRIVALS_PER_SECOND 为 1–100 的整数即可切换到固定到达率，每批含四个查询。最多八批并发，迟到一周期跳过，输出 arrivals 的计划、发起、丢弃、积压和调度延迟。Git 与历史准备串行，批次 p95 只计查询。将两个 CLI 路径都指向同一个冻结版本并设 KANBAN_HIGH_LOAD_COMPARE_PERFORMANCE_WINDOWS=1 可比较运行时计量开关。1.5 秒只读短窗无法覆盖原生投递、日志刷新及长期稳定性，不能单凭此实验认定整机开销达标。另测空闲、弱网、跨机重连与长跑恢复。每组核对最终状态、错误、重试和数据新鲜度。用[验证重跑回放](research/ade-handback-replay.md)区分计算、排队、交接与人工检查。

试点预算为同负载 CPU 增幅不超过 1%，新增常驻内存每进程不超过 32 MiB，新增日志每日每实例不超过 5 MiB，关键交互 p95 增幅不超过 5% 与 10ms 中较宽者。无异常时新增模型调用为零，写入失败不应阻塞业务。噪声高于目标时保留未知。需求超过本地留存或需要跨进程因果追踪时，再以同一负载评估独立时序库或追踪平台。

工作流参考 [OpenAI Performance Factory](https://openai.com/index/how-openai-performance-factory-keeps-chatgpt-fast/)、[Meta 的两类性能调查](https://engineering.fb.com/2026/04/16/developer-tools/capacity-efficiency-at-meta-how-unified-ai-agents-optimize-performance-at-hyperscale/)和 [k6 开放负载](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/)。
