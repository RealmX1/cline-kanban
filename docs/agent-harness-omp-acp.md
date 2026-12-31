# oh-my-pi（omp）与 ACP 接入层指南

oh-my-pi（`omp`）新任务默认通过 **ACP（Agent Client Protocol，JSON-RPC over stdio）** 与 Kanban 通信。可在设置中改回终端，已保存的终端偏好继续生效。本文介绍 ACP 接入、协议兼容问题与冒烟脚本。

> 补充形态事实：omp 另有一条 PTY TUI 通道（`src/terminal/agent-session-adapters.ts` 的 `ompAdapter`，模板是 cursorAdapter——omp 根命令吃**位置 prompt** 并自动提交，不需要 `deferredStartupPromptText`）。两条通道共用 omp 的同一份磁盘会话存储（omp 的 SessionManager 按 cwd 建库），可随时互相切换；走哪条由 `src/core/agent-session-transport-selection.ts` 决定。本文只覆盖 ACP 通道。

## 1. 两种会话传输方式与能力判定

`src/core/agent-catalog.ts` 声明默认通道，当前可执行的通道有 `pty_terminal` 和 `acp_stdio_subprocess`。[Cline 已退役](cline-agent-retirement.md)，历史身份和存储字段只读保留，所有执行入口必须拒绝。

按通道选择面板、投递或停止方式时，已有会话用 `isRuntimeAgentSessionSummaryRenderedAsConversationPanel` 和 `isRuntimeAgentSessionSummaryDrivenByAcpProtocol` 读取 summary 中的实际通道。仅查询目录默认能力时才用 `isRuntimeAgentSessionRenderedAsConversationPanel` 和 `isRuntimeAgentSessionDrivenByAcpProtocol`，不要按 agentId 分支。

## 2. ACP 层骨架（`src/acp-client-session/`）

| 文件 | 职责 |
| --- | --- |
| `acp-protocol-boundary.ts` | **唯一允许 import `@agentclientprotocol/sdk` 的模块**；类型 re-export、`buildKanbanAcpClientCapabilities`、NDJSON stream 接线、`connectKanbanAcpClient` |
| `acp-client-connection-runtime.ts` | 每任务一个子进程 + 握手 + `taskId ↔ sessionId` 双向 Map |
| `acp-session-update-adapter.ts` | SessionUpdate → facet/消息的**单一入口** |
| `acp-session-state.ts` | **唯一 summary 写漏斗**（`updateAcpSummary`） |
| `acp-task-session-registry.ts` + `acp-task-session-service.ts` | 账本与门面 |
| `acp-pending-user-decision-broker.ts` | 「等人拍板」通道（permission / elicitation 的挂起-决议） |
| `acp-agent-launch-catalog.ts` / `acp-session-update-rendering.ts` | agent 启动目录 / 更新渲染 |

协议 SDK 的版本升级、方法重命名、废弃 API 迁移都应只波及 `acp-protocol-boundary.ts`（`acp-protocol-boundary.ts:1-3`）。

**facet 铁律逐字适用**（详见 `docs/session-facet-model.md`）：绝不裸写单个 `userTurnKind`、entry 构造必过 `applySessionFacets`、只推存活度的事件必须显式带当前实质戳。ACP 子进程的真实 pid 由 `deriveAcpFacetPatch` 传入，供 `session-activity.ts` 区分进程存活与退出。

`src/server/runtime-state-hub.ts` 通过 `trackConversationTaskSessionService` 订阅 ACP 服务，按工作区与来源登记，负责批量广播摘要、待答通知和聊天消息转发。

## 3. 接 omp 实测踩出的坑

### (1) `clientCapabilities.elicitation.form` 缺失 ⇒ omp 静默自动批准 plan

omp 的 plan 审批走客户端的 form 型 elicitation；omp 侧逻辑（`acp-agent.ts` 的 `#requestAcpPlanApprovalChoice`）是「client 没声明该能力 → 没有确认界面可用 → **直接放行**」，否则 plan 模式会卡死 agent。这是**安全语义差异，不是 UI 缺失**——外在表现是「plan 模式一切正常，但从不征求你同意」。`buildKanbanAcpClientCapabilities()`（`acp-protocol-boundary.ts:77-86`）因此必须声明它。注意类型是 `elicitation: { form: {} }`（空对象字面量），**不是 `form: true`**。

### (2) `session/cancel` 之后必须回卷所有 pending 的 `session/request_permission`

ACP 规范硬性要求：发出 cancel 后，要把所有 pending 的授权请求以 `{outcome:"cancelled"}` 回掉，否则 agent 侧永远挂着等回复。`AcpPendingUserDecisionBroker.cancelPendingDecisions`（`acp-pending-user-decision-broker.ts:105-113`）就是干这个的；调用点覆盖三条退出路径——`cancelTaskTurn`（`acp-task-session-service.ts:370-378`）、`abortTaskSession`（:388-394）、连接关闭（:409、:431 等，且刻意放在最前面，先于发 `session/cancel`）。

### (3) omp 把 provider 层错误当普通正文发，`stopReason` 仍是 `end_turn`

实测：AWS SSO 过期、OpenRouter 余额不足这类失败，omp 都作为普通 `agent_message_chunk` 正文流出发送，回合照常以 `end_turn` 收束。**协议层区分不出「真回答」与「凭据失效」——别指望用 stopReason 判失败。**

### 其它协议怪癖（都要兜）

- `current_mode_update` 发的字段是 `currentModeId`；规范示例里写的是 `modeId`——两种都兜（`acp-session-update-adapter.ts:208-216`）。
- `tool_call_update` 的 `content` / `locations` 是**整体替换**语义，不是追加——客户端整条重写而不是拼接（:123）。
- `plan` 更新每次都是**全量列表**，客户端整体替换，故只维护一条消息反复重写（:177）。

## 4. 协议冒烟脚本

`scripts/acp-protocol-smoke.ts`：不经 Kanban UI 与看板状态机，直接对真实 ACP agent 做协议级冒烟，用来最快定位「Kanban 的 ACP 客户端 ↔ agent」之间的协议不匹配。

```bash
npx tsx scripts/acp-protocol-smoke.ts
```

- 前置：`omp` 在 PATH 上且已完成 provider 登录（ACP 直接复用 `~/.omp` 的凭据）。
- 冒烟别的 ACP agent：用 env 覆盖——`KANBAN_ACP_SMOKE_BINARY` / `KANBAN_ACP_SMOKE_ARGS`（逗号分隔）。
- 默认参数 `acp,--approval-mode,yolo`；脚本在临时目录造两个 `.ts` 文件，要求 agent 用工具列文件并回 `DONE`，过程中自动 allow 权限请求、打印 elicitation 与观察到的 update 种类。
