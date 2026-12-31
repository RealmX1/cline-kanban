---
name: kanban-performance-investigation
description: 在 Cline 看板调查卡顿、并发容量、后台资源、Agent 与工具耗时、性能回归、观测开销或复查历史优化时使用。支持从没有告警的稳定负载主动寻找浪费。
---

# 看板性能调查

先写出可观察的工作结果、比较对象和反例。例如，后台 Git 等待增加时，前台接受延迟是否也增加？相似负载下没有长等待的时段如何表现？

## 取证

1. 使用绑定 CLI 的 `diagnostics performance --since 6h --compare --group-by workload --json`。大报告先用脚本按启动代和负载过滤，限制输出。只需某条线索时用 `performance explain --metric event-loop-delay` 或 `performance overhead`。缺失、无样本、版本不符与真正零值分开。若已部署 CLI 尚不支持，仓库根用 `node --import tsx src/cli.ts diagnostics performance`。
2. 以 `--until` 固定时间，复核实际覆盖、机器、版本、睡眠、前后台、项目和历史规模。跨进程重启不相减累计值。切换 workload 分组时注意 5 分钟资源快照的近似性。按 [测量与实验手册](../../../docs/agent-driven-performance.md) 选择浏览器、原生事件、进程、网络或交付证据。原始转录与订阅配额不进入报告。
3. 同一次异常先按操作、启动代和区间去重。除了回归，检查长期每单位工作量消耗最高的路径，并抽查没有告警的同类正常窗口。分别保留用户等待、成功量、资源投入、观测投入。不要用调用次数代替模型轮次。
4. 按影响范围和可验证性排列假设，列出至少一个能推翻首选解释的观测。证据不足就报告缺口。高影响结论由独立上下文核对冻结证据，避免提前提供结论。

## 复现和复查

- 用隔离实例、确定性合成语料与本地模型桩，冻结代码、依赖和工作负载分布。先 A/A，再五对 AB/BA。调试 profile 与正式计时分开。长实验用现有后台监督或单次程序化等待，普通工作争用时让出。没有新证据时不反复唤醒模型。
- 用另一个未参与调优的负载核对语义、失败与恢复、容量和资源转移。不得为提速削弱正确性、跳过测试或擅自更改生产实例。修改、同步和部署沿用任务授权。
- 调整观测实现后，在仓库根运行 `node --import tsx .codex/skills/kanban-performance-investigation/scripts/calibrate.mjs`。微实验只校验计量原语的扰动，整机开销另测。
- 选两份同环境、等长、不重叠的完整分组报告，运行 `node .codex/skills/kanban-performance-investigation/scripts/recheck.mjs before.json after.json 6-15`。同档有多个启动代时依次追加两个 writer。复查未再观察到的候选，不能直接判定已修复。
- 沿用任务的工作记录保存时间范围、复算入口、原始假设和反证、结论与可信度、对照和保留场景、观测开销、实际收益。候选逐项记已证、误报或未知，另记未命中样本中的新发现。只有真实部署环境才能核实的结果按 PDV 规则登记。
