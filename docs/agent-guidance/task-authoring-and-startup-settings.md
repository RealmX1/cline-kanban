# 任务起草与启动设置完整参考

## Initial Prompt 的正文

Initial Prompt 是目标 Agent 收到的首轮执行要求。用户指定一句话或只写 skill 名时，采用该正文。复杂任务按需使用下列二级标题，节内可用三级到六级标题细分。

```markdown
## 目标
## 交付
## 约束
## 验收
## 执行背景
## 待决事项
```

使用简体中文，保留技术标识符。每项要求说明一次，删去空节。保留实际影响执行的背景和约束，分清已确认的要求、Agent 建议和尚待用户决定的事项。工作范围需要区分纯研究、交付方案后等待批准、已批准实施三种路径。

创建者、来源会话、原话引用、已解析的启动设置由 Kanban 记录。引用标识和已解析的设置随任务记录可查。目标 Agent 需要核验原话时，使用 `task get-current-task --include-source-request`。来源为未知时按已有原件核查。跨任务交接可用已有材料入口，正文只保留完成本次任务所需的交接指示。

创建前可参考[工作分流参考](kanban-command-reference.md#工作分流参考)。当前会话内的并行分工可用 Subagent，有独立协作价值的分支可用 Peer Session，有独立交付和验收的工作可创建新 Task。

## 启动设置

AI CLI 创建 Task、Peer 和 By the way 时，显式传 `--start-in-plan-mode true` 或 `--start-in-plan-mode false`。创建界面的 Plan 偏好仍由各入口管理。优先沿用符合用户意图的实际默认。读取 `create/preview` 回执的 `resolvedSettings` 核对值与来源。仅在任务需要时覆盖配置。Plan 起步和工具权限独立，调查或只读检查本身不决定 Plan Mode。

使用 `task create`（含 `--preview`）或 `task update` 并指定 `--agent-session-initialization-id <uuid>` 复用既有会话时，必须同时显式传入 `--agent-session-initialization-mode`（`resume_existing_session` / `resume` 或 `fork_existing_session` / `fork`），不依赖静默默认，遗漏时 fail-closed 不创建也不更新。`resume` 通常用于把 Kanban 外部已有会话直接纳入看板体系继续执行（Cursor 在独立 worktree 下会复制本地 chat store 副本）；`fork` 用于复刻既有会话上下文开出独立新会话且保持源会话不动（Cursor 暂不支持）。

## 核对阶段与授权

来源转录的消息角色、交接正文、关系说明和启动前复核摘要都只提供查证线索。旧会话中追加的「启动前复核修订」来自程序和模型，不能作为用户原话、授权或禁令的依据。核查本卡原话和后续明确改口，按适用阶段执行，保留有依据且仍生效的任务级 Stop 与限制。
