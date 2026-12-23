# 工程文档

本目录是 Kanban 本身开发者的上手起点。

目录划分沿用小型工程团队的常见做法：

- `README.md` 介绍产品、本地搭建与日常使用。
- `docs/` 存放面向人类的稳定上手与架构参考。
- `.plan/docs/` 存放活跃计划、交接记录，以及大型重构的深层变更历史背景。

新接触代码库时，按以下顺序阅读：

1. [`../README.md`](../README.md)——产品概览与本地搭建。
2. [`architecture.md`](./architecture.md)——系统图、运行时模型与关键文件导读。
3. [`cli-environment.md`](./cli-environment.md)——CLI/hook 环境变量（超时、运行时 host/port、hook 上下文）。

## 机制深挖

仅凭代码难以还原的子系统，详细参考如下：

- [`session-facet-model.md`](./session-facet-model.md)——双轴会话状态 facet 模型（turnOwner / liveness / userTurnKind）及其三条铁律。
- [`agent-output-timestamps.md`](./agent-output-timestamps.md)——卡片时长药丸的字段模型与 `lastSubstantiveOutputAt` 写路径。
- [`task-reference-relation-modeling.md`](./task-reference-relation-modeling.md)——创建任务与既有 Relations Section 的共享人工建模、多跳图、原子保存、草稿恢复及索引 agent 接入边界。
- [`architecture/shared-task-indexing-support-agent.md`](./architecture/shared-task-indexing-support-agent.md)——共享任务 Context、无状态 Claude/Codex 内核、关系分诊与 RVF 接口、幂等处置和补查。
- [`terminal-io.md`](./terminal-io.md)——output-reaction 框架、持久终端 visibility 协议，以及 PTY/argv 特殊字符安全。
- [`agent-harness-kimi.md`](./agent-harness-kimi.md)——Kimi Code 终端 harness 接入（延迟 prompt 注入、TOML hooks、预置 home）。
- [`agent-harness-omp-acp.md`](./agent-harness-omp-acp.md)——oh-my-pi（omp）ACP 传输层及其协议坑。
- [`orchestrated-task-standing-authorization.md`](./orchestrated-task-standing-authorization.md)——编排任务名下的卡如何登记、核对及撤销合入本机 main 和本机部署的长期授权。
- [`agent-context-management.md`](./agent-context-management.md)——如何编写、分诊与维护 agent 上下文文件（AGENTS.md / CLAUDE.md / rules / skills）。
- [工程实践检索与采用记录](./engineering-practices/README.md)——从问题找一手资料，按来源或代码位置反查采用理由与验证结果。

## ADE 研究与设计讨论

- [交回验证离线回放](./research/ade-handback-replay.md)从明确指定的本地原件核对实际执行、重验理由、证据缺口和等待。
- [持续监测与反馈闭环计划](./research/ade-monitoring-feedback-plan.md)按现有主线校准职责与试验顺序，从同步重复验证开始检验。
- [持续观测、验证与工程改进](./research/ade-observability-and-continuous-improvement.md)讨论如何从真实工作轨迹发现问题、追溯历史改动并验证长期收益。
- [信息、注意力、任务承诺与探索](./research/ade-attention-management-and-exploration.md)讨论如何识别反馈与资源挤占、检验瓶颈假设、调整投入并保留探索空间。

## Runbook

- [`runbooks/agent-cli-capability-probing.md`](./runbooks/agent-cli-capability-probing.md)——外部 agent CLI 的低成本能力探测。
- [`runbooks/runtime-summary-field-and-toggle.md`](./runbooks/runtime-summary-field-and-toggle.md)——新增 `RuntimeTaskSessionSummary` 字段或持久化全局设置开关的全栈链路。

## 决策记录与事故复盘

- [`adr/0001-stage-first-overview-uses-raw-column-membership.md`](./adr/0001-stage-first-overview-uses-raw-column-membership.md)——（已 Superseded）已退役的 Board Scope 旧首页按 raw 列归属判定 stage 成员。
- [`adr/0002-plan-mode-permission-mode-orthogonal.md`](./adr/0002-plan-mode-permission-mode-orthogonal.md)——plan 起步与权限档位是两条正交轴。
- [`post-mortems/event-loop-stall-lock-crash.md`](./post-mortems/event-loop-stall-lock-crash.md)——事件循环停摆被文件锁 compromise 处理放大，导致整个多项目服务器进程退出。

## 功能术语表

- [`context-board-scope-all-projects-and-single-project-scope.md`](./context-board-scope-all-projects-and-single-project-scope.md)——Board Scope（All projects）与单项目范围、All projects 首页分区列看板、建卡目标项目的领域语言。
- [`context-inter-work-unit-relation-modeling-overhaul.md`](./context-inter-work-unit-relation-modeling-overhaul.md)——dd2db 工作单元间关系建模重构的领域语言：工作单元、行动者、关系账本事件、记录型与断言型关系等（从仓库根 `CONTEXT.md` 迁入）。

说明：`docs/architecture.md`、`DEVELOPMENT.md`、`web-ui/README.md` 等上游继承的人类向文档仍为英文（属既定策略）；新增 agent 向文档以中文为主。

日常上手所需的内容在本 `docs/` 目录内自足。活跃计划与交接记录可能仍留在 `.plan/docs`，但新工程师理解当前架构不需要读它们。

新增工程文档时，优先把稳定的解释放在这里，并从本索引链接。

- [持久多轮查卡与工作台](architecture/task-lookup-conversations-and-workbench.md)：查卡模式、持久历史、共享 Context 与查询 API。
