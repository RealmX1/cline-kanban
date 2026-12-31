# 独立任务简介与会话进展

主标题（`title`）保留最初的问题、触发场景或期望效果。可选副标题（`taskSubtitle`，最多 120 字）写已知发现、方案或结果。简介（`taskDescription`）描述背景与范围，Task Progress 记录实际进展，Initial Prompt 保留原始需求与来源。

例如主标题「在 Mac 上按 Ctrl+K 删行却打开搜索」，查明后补上副标题「保留原生行尾删除，搜索改用 ⌘K」。建卡可以留空副标题，后续按发现更新。只有目标变化或原名失准时才修改主标题。旧卡不自动回填。

建卡、编辑与行内改名都支持副标题。CLI 的 `task create`、`task update`、`task rename-current-task`、`task record-current-task-progress` 均支持 `--subtitle`。省略保留，空字符串清除。只更新副标题可随进展提交，需带读取版本。名称版本同时保护两行，人工调整后旧的自动命名请求失效。搜索标题时也匹配副标题。对其他设备写入副标题会先核实支持情况，无法确认时整次写入失败。

对外名称采用 Task Progress（任务进展）；Task Status 继续表示看板列，避免把执行轨迹与看板阶段混在一起。

## 创建、编辑与 Agent 更新

共用创建／编辑窗口提供「任务简介」，创建请求、冻结提交、编辑草稿、后台保留及跨项目入口携带同一字段。CLI 的 `task create` / `task update` 支持 `--description`；显式空字符串清除简介，不修改 prompt。独立任务草稿已有范围描述不超过 4000 字时复用为初始简介；较长范围继续保留在原始草稿与要求中，由实施阶段核对简述。

连续创建成功后，正文、主副标题、简介及附件一起复位，设置继续保留，避免上一张卡的简介进入下一张卡。

计划完成、获准开始实施时，Agent 必须核对 Task Name 并更新简介，保留主标题时省略 --title；后续更新进展时按已批准目标、范围或方案变化按需同步。新会话共享指导给出该要求，现有会话调用旧阶段目标入口时也会获得新入口提示。指导和 `implementationStarted` 声明不证明人类批准，更不改变权限档、Plan Mode、看板列或执行资格。

```sh
kanban task get-current-task
kanban task record-current-task-progress \
  --implementation-started \
  --subtitle '分批读取候选会话' \
  --description '全范围轻索引选择 0–10 个候选，仅阅读所选主会话的用户输入、问题作答与末次答复。' \
  --expected-task-updated-at <上次读取的task.updatedAt> \
  --text '开始实现分级上下文'
kanban task record-current-task-progress \
  --previous-entry-id <上次回执的currentProgressEntryId> --previous-outcome completed \
  --text '实现完成，验证分批与持久化'
```

运行时按任务、会话及标准化请求（含上一条 ID 和版本）自动生成幂等键，原样重试即可。显式传入 `--progress-entry-id` 仍优先，适合刻意新增相同请求。回执 `progressEntryId` 指本次记录，`replayed` 表示复用，`currentProgressEntryId` 指可继续更新的条目，没有时为 null。重放旧请求时两项 ID 可以不同。无前驱的相同请求即使跨回合也会复用历史记录。

`task get` 返回独立简介和 `task.session.agentWorkProgressEntries`，可读取上一条 ID。更新任务概况必须带读取时的 `task.updatedAt`；并发变化返回 CONFLICT，先读取最新概况，保留后来改动再提交。进展更新以预期上一条 ID 检查并发，条目 ID 是幂等键；同 ID 同内容不重复写，同 ID 不同内容拒绝。需要修正方案时，同一次调用可带 title / description 与相应版本。`--outcome completed` 可以记录最后一条已完成结果，不必制造新的待办。

## 进展与 To-do 的区别

原生 To-do 是可以调整的执行计划；Progress 是低频的实际阶段轨迹，不要求预先列出整个任务。更新时标记上一条 completed / abandoned，必要时写原因，再追加当前进展。失败、放弃路径与成功保留不同结果，不用换阶段自动推断成功。

轨迹保存在所属逻辑会话的 `agentWorkProgressEntries`，携带原生会话和 runtime incarnation 来源。Task 查卡与卡片只读取当前主会话的投影；旁支可以更新自己的进展，不能通过该入口改主任务概况。任务概况与进展在同一次 workspace 快照提交中持久化，然后通过现有 summary 漏斗推流。延迟到达的旧快照不能删除已记录轨迹，也不能把终态恢复为进行中。已有卡的简介只经显式字段操作修改，整板保存保留其最新值，既不能删除新字段，也不能复活已清空的简介。

新输入使旧活动显示为历史，同一原生会话仍可明确完成或放弃上一项；换原生身份不能把旧目标复活成当前进展。旧阶段目标继续兼容读取，导入时标为「结果未记录」。旧 set / clear 命令在已有轨迹上更新时，不能把被替换或清除的条目自动打勾。

ACP 冷恢复在首次 summary 广播前恢复同一逻辑会话的持久进展、旧目标及失效水位，再合并已有活体记录；其他会话的摘要不能导入。重建运行时不会给旧进展改写来源或自动宣告完成。

卡片默认只显示最新进展；会话详情可展开历史。进展打勾只证明 Agent 声明该阶段完成，不代替实现、提交、合入、部署或 PDV 证据。旧 `taskDescriptionLastUpdatedAt` 仍表示历史正文及附图的内容更新时间，本次没有重定义其排序语义。

## 长程任务四层进度模型、两级跨轮目标与写入边界（ca6d3）

为解决长程多设备任务（如三机并行部署）中“当前阶段、已做事项、剩余目标、阻塞原因与实测证据混在一起或不可见”的问题，进展界面采用四层语义硬隔离：

1. **可变原生计划（只读）**：被动采集 ACP `plan`、Claude `Task*`/`TodoWrite` hook 与按需读取的 Codex rollout `update_plan` 完整列表（上限 50 条，覆盖写）；协议不支持或本轮未触发显式标注；新用户输入、会话切换或交接自动降级为历史失效快照。绝不要求工作 Agent 维护第二套细粒度清单。
2. **本轮已做事项（回合分段 Progress）**：沿用既有 `agentWorkProgressEntries`，按回合边界拆分为「本轮进展」与默认折叠的「早先轮次历史」。
3. **跨轮剩余交付目标（两级 `Phase → Objective`）**：可选、低频、Task 级粗粒度结构（保存于 `card.taskDeliveryObjectivePhases`，跨换原生会话/交接/重启保留）。支持多 Phase 演进并将已完成 Phase 折叠归档（`archived`）；列表轻摘要（`longRunningProgressDigest`，≤200 B）与查卡索引仅统计 `active` Phase，避免旧阶段膨胀广播或上下文。CLI 入口为 `task objective upsert|archive-phase|reopen-phase` 及 `record-current-task-progress` 可选附带，受 `expectedTaskCardUpdatedAt` 乐观锁与归属校验约束。
4. **实测结果与验收证据（客观真相）**：只读聚合 `task-command-execution`（含标准 `structuredProgressSnapshot` 及本地部署执行器兼容适配、缺字段显式标未知）、PDV 实测项、外部工作流快照、已发布可视化与 Findings；支持同任务多目标设备及关系邻域对端实例并行状态矩阵（对端查询 `runtime.getTaskLongRunningProgressSnapshot` 登记在 `read` 白名单，离线或老版本 Fail-Closed 标未知）。

**四方写入边界与硬红线**：Worker 仅维护低频 Progress 与可选自身粗粒度目标；Orchestrator 维护自身协调卡目标与关联关系，不得越权覆写其他活跃卡；Producer 仅写冻结结果文件；Runtime 唯一权威维护 Facets、监督重试预算与只读投影。原生计划勾选、Progress 完成、跨轮目标标 `achieved` 或后台进程退出码 0，均**绝不自动宣告验收、不写 PDV `verifiedAt`、不自动移列、不自动投递后续 Prompt**。

**多端入口**：桌面与跨项目卡片均在右侧附着栏 `TaskCardSideAttachments`（与 `PDV`、`关联` 同列）提供「进度」悬停详卡页签（250ms 浮出、移入保活、点击钉住并可一键固定到工作台）；详情页提供 `TaskWorkbench` 的 `task_progress` 模块；手机 Focus View 提供卡头 1 行跳转入口与独立「进度」页签。

## 后续接点

Task Force 的启发式触发、独立分身汇报见 Linear REA-29；自动 Rewind 见 REA-28。分身将来需要明确委托和真实来源，不能伪装成主会话或绕过版本检查。原任务完成后基于 Agentic Context Management（参考 Microsoft Research Freehand 思路）开新 Task 继承并围绕新目标主动精炼 Session Context 的机制，另由独立任务（`ws-a` `18b0a`）承接，不与本进度界面耦合。本次不实现这些编排，也不额外注入主会话催报回合。
