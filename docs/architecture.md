# Architecture Overview

Kanban is a local Node runtime plus a React app for running many coding-agent tasks in parallel.

当前执行通道只有两种，由 `src/core/agent-catalog.ts` 声明：

- `pty_terminal`：运行原生 CLI 的 PTY 会话，归 `src/terminal/` 所有。
- `acp_stdio_subprocess`：omp 可选择的 ACP 子进程会话，归 `src/acp-client-session/` 所有；omp 默认仍为 PTY。

浏览器是控制面，本地运行时持有状态与执行资格；两条通道共用 runtime API 和状态推流。
`in_process_cline_sdk` 只保留为历史数据标识，Cline 执行及专属界面已删除，见 [退役说明](cline-agent-retirement.md)。

## Request and Stream Diagram

```text
User action in UI
    |
    v
component
    |
    v
hook or runtime query helper
    |
    v
TRPC client
    |
    v
app-router.ts
    |
    v
runtime-api.ts
    |
    +--> terminal/session-manager.ts for CLI-backed agents
    |
    +--> cline-task-session-service.ts for native Cline
    |
    +--> acp-client-session/acp-task-session-service.ts for ACP-backed agents


Live runtime output
    |
    +--> terminal session summaries
    |
    +--> Cline summaries and chat messages
    |
    +--> ACP session summaries
    |
    v
runtime-state-hub.ts
    |
    v
websocket stream
    |
    v
browser runtime state hooks
    |
    v
board, detail view, sidebar, and terminal panels
```

## The Mental Model

Kanban is easiest to understand if you separate it into three layers of responsibility.

The browser layer is the presentation and orchestration layer. It renders the board, detail view, settings, and terminal or chat surfaces. It also owns short-lived UI state such as panel visibility, form drafts, and optimistic message rendering.

The runtime layer is the control layer. It decides what session to start, where it should run, what worktree or workspace it belongs to, what command or SDK session should be used, and what state should be streamed back to the browser.

The execution layer is the actual agent implementation. For most agents that means a CLI process attached to a PTY. For Cline that means the published SDK packages with their own provider store, session host, and persisted session artifacts. For oh-my-pi (`omp`) on its ACP channel that means a stdio subprocess speaking the Agent Client Protocol.

That split explains a lot of the architecture:

- the browser should not be the source of truth for session lifecycle
- the runtime should coordinate work, not render UI
- the Cline integration should adapt the SDK instead of copying SDK responsibilities into Kanban

## Runtime Modes

Kanban currently supports four runtime modes.

| Runtime mode | Used for | Scope | Backing implementation | Why it exists |
| --- | --- | --- | --- | --- |
| CLI-backed task terminal | Claude Code, Codex, Cursor, Gemini, OpenCode, Droid, Kiro, Kimi, and similar agents | task-scoped | PTY-backed process runtime | these agents are command-driven CLIs and already fit the terminal model well |
| ACP-backed task session | oh-my-pi (`omp`) when its ACP channel is selected | task-scoped | ACP client session over a stdio subprocess | ACP carries structured session updates, permission requests, and plan approvals that raw terminal scraping cannot express |
| Workspace shell terminal | the bottom shell panel | workspace-scoped | PTY-backed shell process | this is for manual commands in the repo, not task execution |

The crucial point is that Cline is not just "another agent command". It is a native runtime path. Treating it like a terminal process would throw away useful structure that the SDK already gives us.

## Why Cline Is Different

The codebase draws a hard line between Cline and the rest of the agent catalog.

Most agents are binaries. We launch them, stream their terminal output, watch for transitions, and kill the process when the session ends.

Cline is different because the SDK already owns several concerns that a CLI runtime does not:

- provider settings
- OAuth login and refresh
- session hosting
- persisted session history

Because of that, the architecture is intentionally split:

- Cline uses a native chat path
- most other agents stay on the PTY path
- omp can use the ACP stdio path instead of terminal scraping
- the UI still sees a shared runtime surface, but the implementation behind it differs

This is one of the most important architecture choices in the repo. If someone accidentally starts pushing Cline back toward "just another CLI", the system gets worse, not simpler.

## Core Concepts

These terms come up everywhere in the codebase.

| Concept | Meaning | Why it matters |
| --- | --- | --- |
| Workspace | an indexed git repository that Kanban has opened | most browser and runtime state is scoped to a workspace |
| Task card | a board item with a prompt, base ref, and review settings | a task is the unit of work the board cares about |
| Worktree | a per-task git worktree | most task agents run inside one |
| Task session | the live runtime attached to a task card | this may be a PTY process, a native Cline session, or an ACP stdio subprocess |
| Home agent session | a synthetic, project-scoped session used by the sidebar agent surface | this lets the sidebar reuse existing runtime primitives without creating a real task card |
| Runtime summary | the small state object the board uses to know whether a session is idle, running, awaiting review, interrupted, or failed | this is the bridge between long-running agent work and the UI |

## Who Owns What

One of the biggest cleanup themes was making ownership clearer. The system is much easier to work on if every concern has one obvious owner.

| Concern | Primary owner | Notes |
| --- | --- | --- |
| board state, workspace state, review state | Kanban | this is product state, not SDK state |
| worktree lifecycle | Kanban | task worktrees are a Kanban concept |
| Agent 子进程生命周期 | Kanban | the terminal runtime owns process start, resize, output, and stop |
| UI rendering state for detail view and sidebar | browser hooks and components | local UI state belongs in the frontend |
| live state fanout to the browser | `runtime-state-hub.ts` | the browser should react to streamed state, not poll |

If a change feels awkward, it is often because ownership is being blurred.

## Backend Architecture

The backend has a few important subsystems, each with a different job.

### TRPC layer

`app-router.ts` defines the typed contract between the browser and the runtime.

`runtime-api.ts` is the coordinator behind that contract. It should be the front door for runtime procedures, but not the place where deep session logic accumulates. A good rule of thumb is that `runtime-api.ts` should route and validate, then hand off to the terminal runtime, ACP session services, workspace logic, config helpers, or git helpers.

### Terminal runtime

The `src/terminal/` area owns everything process-oriented:

- choosing what binary to run
- launching PTY sessions
- resizing and streaming terminal output
- translating process lifecycle into Kanban runtime summaries
- handling the workspace shell terminal

This is the path for Claude Code, Codex, Cursor, Gemini, OpenCode, Droid, Kiro, Kimi, and any other command-driven agent.

### ACP client session

The `src/acp-client-session/` area owns the ACP transport: agents that speak the Agent Client Protocol (JSON-RPC over stdio) instead of running inside a PTY. Today that means oh-my-pi (`omp`) on its ACP channel.

ACP 的职责划分为： `acp-protocol-boundary.ts` is the only module that imports the ACP SDK, `acp-client-connection-runtime.ts` owns one subprocess and handshake per task, `acp-session-update-adapter.ts` translates streaming session updates into Kanban facet and message mutations, and `acp-task-session-service.ts` is the facade `runtime-api.ts` talks to. An ACP agent is a real child process, so its pid feeds the same liveness rules a PTY session would.

### Workspace and config

`src/workspace/` owns worktree creation, lookup, cleanup, and turn checkpoints.

`src/config/runtime-config.ts` owns Kanban preferences such as selected agents, shortcuts, and prompt templates. It should not become a second source of truth for Cline secrets, OAuth tokens, or SDK provider state.

### State streaming

`runtime-state-hub.ts` is the central fanout point for live updates. It listens to terminal summaries, Cline summaries, Cline messages, workspace metadata, and workspace state changes, then broadcasts websocket messages that keep the browser in sync.

This is important because Kanban is not designed around browser polling. The runtime is long-lived and streams state outward.

`projects_updated` 是全局消息（覆盖全部已注册项目，切项目不清空）。跨项目视图都从它的 per-project 投影读：`inProgressTaskDetails`（顶栏项目切换器的 live 计数）与跨项目切换面板（Focus View 左栏与 All projects 首页）的 `crossProjectTaskSwitcherEntries` 由同一个 per-card 构造函数产出，会话事实覆盖两种 transport（Terminal manager + hub 订阅的 ACP），未加载项目读 sessions.json 的文件戳缓存（`server/persisted-task-session-facts-cache-for-unloaded-projects.ts`）。就绪通知 `task_ready_for_review` 同样投给全部客户端。术语与边界见 `docs/context-cross-project-recently-active-task-switcher.md`。

两个**有意的轮询例外**：
- workspace diff 是定时轮询。
- 跨项目切换面板里各行（含当前项目里不在推流探测范围内的行）的 git 元数据（ahead/behind、未提交改动）由面板按需轮询 `projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries`，服务端按 (workspaceId, taskId) 缓存（`server/cross-project-task-worktree-git-metadata-cache.ts`）。`workspace_metadata_updated` 只为有浏览器连着的项目推流；而未提交改动几秒一变，并入 `projects_updated` 会让整份广播变频繁。单任务探针与 git spawn 并发上限由 `workspace/task-worktree-git-metadata-probe.ts` 统一提供，推流 monitor 与按需缓存共用。

`workspace_metadata_updated` 的**探测范围由每个连接声明**（2026-10-05）：单项目范围要整个项目，All projects（Board Scope）只要焦点任务（服务端并上 auto-review 的 Review 列任务），同一项目多个连接取并集。初值在 WS URL 参数里，之后经状态流**唯一一种浏览器 → 服务端消息** `declare_workspace_metadata_probe_scope` 更新（schema `runtimeStateStreamClientMessageSchema`）。这样跨项目打开不必等目标项目每张卡的 git 跑完才收到快照。细节与代价见 `docs/context-cross-project-recently-active-task-switcher.md` 的 Workspace Metadata Probe Scope。

## Frontend Architecture

The frontend is also easier to navigate if you think in responsibilities instead of folders.

`App.tsx` is the composition root. It wires together the major hooks, determines which high-level surfaces are visible, and hands state down into the board, detail view, dialogs, and terminal areas. It should not become a second runtime orchestrator.

Hooks in `web-ui/src/hooks/` are where most domain logic lives. This includes project navigation, workspace synchronization, task-session actions, review behavior, 结构化聊天状态, and the home sidebar agent lifecycle. If you are looking for "how does this behavior actually work?", the answer is usually in a hook, not a component.

Components in `web-ui/src/components/` are mostly rendering and composition. Good frontend changes often mean moving runtime-aware logic into hooks and leaving the component to render a view model.

`web-ui/src/runtime/` holds client-side query helpers and persistence glue. One of the guardrails we now enforce is that raw workspace TRPC client creation should stay concentrated in the runtime query helpers rather than spread through arbitrary components.

### Task card handler chains（当前项目 / 其他项目）

`TaskCardBody` 按「项目与归属／Git／时间摘要 → Agent 与标题 → 独立状态提示 → 阶段目标 → 当前行动与详情」呈现（标题后置以保证精简行 hover 展开、标题扩展为多行时上方元信息零抖动）。摘要由单层 CSS Grid 承载：顶行全宽归属条（`col-span-3`，左侧项目图标与名称、右侧跨设备归属徽标 `max-w-[52%]` 截断，避免与项目名在首列抢占溢出）；下方为固定三列遥测区（`34fr | 28fr | 38fr`）：第一列时间药丸（有第二遥测行时 `row-span-2` 纵跨两行；无 Git 元数据的 Backlog 卡 `col-span-3` 占满第二行），第二列为 base 关系／部署覆盖，第三列为 Dirty／已提交 Diff。开启 Git 元数据时即使 Dirty 与已提交 Diff 两项均为空，第三列仍保留固定轨宽，确保同列卡片的第二列纵向对齐不向右漂移；第二遥测行两项皆空时仅折叠该行而不改变三列比例。Dirty 文件数使用 `Files` 图标并保留读屏文字；同行格子等高且格内内容垂直居中。窄宽只允许单元格内部换行，项目名优先读取现有项目上下文的正式显示名，按最多 20 个可见字符截断并保留完整 Tooltip 和无障碍名称。摘要由 `task-card-summary-metadata.tsx` 和 `task-activity-elapsed-time-pills.tsx` 统一实现；跨项目缩略行、悬浮展开与固定展开复用 `cross-project-task-switcher-row-summary-metadata.tsx` 的同一条目数据，完整卡片仍按需加载并复用实例。接受待确认、排队和恢复提示不得回流到摘要。

卡壳不预留附着区，PDV 与关联导航在桌面经 Portal 脱离列裁切，贴着卡面右侧排列，接近浏览器右沿时翻到左侧；React 归属与 `aria-owns` 保留在原卡。桌面按悬停、键盘聚焦或附加面板打开显示，触屏操作移入卡底并保持至少 44px 命中区。Prompt 与结案主按钮用 `long_press_primary_button` 显式启用附加菜单（500ms、移动超过 8px 取消），终端重启保留独立菜单入口；新触摸手势在捕获阶段清除缩略行上一轮释放点击的抑制状态。

Focus View 左栏（`ViewingSystemPanel`）的分组标题用 `FocusViewGroupHeader`：普通标题为 28px / 13px；具备鼠标 hover 的桌面上，视口外分组使用 24px 无名称项，名称与数量通过 Tooltip 和无障碍描述保留。连续紧凑项按至少 96px 宽、4px 间距多列排列，焦点副本独占整行，上下轨道中只有一个标题的行铺满宽度。Pinned 展开时固定展示并独立滚动；收起且不保留焦点行时，经 `fixedTopGroupIds` 并入共享顶轨及遮挡、跳转预算。触屏仍使用带名称的普通单列标题。其他标题是否压缩按分组范围判定，与选择哪张任务无关。

排列、吸顶分类、焦点副本限高和跳转统一使用 `stage-header-rail-geometry.ts` 的行模型。跳转按目标落点预测排列；首次挂载完整焦点副本后只补齐同一次跳转，用户已自行滚动时取消补偿。修改标题几何时同步验证 `focus-view-compact-group-headers.spec.ts` 的真实组件场景，不能重新引入“分组数 × 单行高度”的假设。

Focus View 的 Pinned 固定区与普通分组共用 `FocusViewGroupHeaderRails` 测得的滚动条避让宽度；Pinned 自身出现占宽滚动条时，把该滚动条伸进这条预留槽，分组外框和其中的卡片都与普通分组对齐。面板的 `data-focus-view-column-scroll-boundary` 同时界定固定区与吸顶区的滚轮归属。内部内容可滚时保留原生滚动，到边界后接续同列主列表；外层 rail 仅在主列表到边界后自行滚动，避免标题的少量溢出吞掉整次滚轮。缩放与横向手势保持原生行为，Portal 弹层不属于此 DOM 边界。

卡片的 Tooltip、快捷菜单、侧边按钮及统计／便签／关联预览通过 `use-task-card-portal-wheel-scroll-forwarding.ts` 在挂载时关联触发控件，嵌套 Portal 沿原入口找到所属卡片和列。浮层自身能滚时保留原生滚动，到边界后复用吸顶栏的滚轮接续；所属列到边界后停住，不滚动页面或相邻列。普通卡片之外的 Tooltip 不转交滚轮。紧凑卡片和跨项目精简行使用同一低对比灰色内描边与浅底色，让摘要和标题归属于同一卡面，内描边不改变测量尺寸。

手机首页（≤768px）在两种范围下都渲染统一任务视图的竖排面板（`docs/viewing-system-scope-grouping-and-activity-window.md`）：行是精简行，长按展开完整卡片。2026-12-01 前单项目手机首页是按阶段竖排的看板卡列表（`compactRowWithExpandableDetails` 展开按钮、触屏拖拽），随单项目看板一起退役。

2026-12-01 起没有 `BoardCard` / `BoardColumn` / `KanbanBoard` / `ColumnContextPanel` 了：首页与 Focus View 左栏都是统一任务视图的行（`docs/viewing-system-scope-grouping-and-activity-window.md`），完整卡片只在行展开（hover 浮层 / 固定展开）、Focus View 焦点卡与 Sticky 副本、手机详情顶部卡里出现，卡体统一是 `TaskCardBody`，不再有拖放与 `data-task-id`。commit / open PR 已从所有卡片入口移除，仅保留 Focus View 的 agent 面板入口（`card-detail-view.tsx` 中的 `AgentTerminalPanel` / `AgentConversationChatPanel`）。

卡片动作的 handler 集合按**卡属于哪个项目**分两条链，新增或修改卡片动作时两条都要接：

- 当前项目的卡：App 单点组装 `currentProjectTaskCardsForRowExpansion`（`use-current-project-task-cards-for-cross-project-task-switcher-row-expansion-on-board-scope-home-page.ts`），经宿主 context 交给首页与 Focus View 左栏的行展开；Focus View 焦点卡在 `card-detail-view.tsx` 组装。卡片按钮的渲染条件与 handler 门控都走 `task-card-business-props.ts` 的 `buildTaskCardBusinessProps`，不要在宿主里手抄 stage 门控。
- 其他项目（含同源组里其他设备）的卡：`use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher.tsx` 按卡、按 workspace 构造 handler，不带 overlay（那个项目的 board 不在浏览器里，结果随广播回来）。

卡片按钮可能满足自身 `columnId` 渲染条件，却因宿主未传入 handler 而点击无效；此类问题曾多次发生（旧 `BoardCard` 双宿主链时代），新动作要在两条 handler 链与 `buildTaskCardBusinessProps` 里一起核对。

**普通自动移列由运行时执行**。PTY、ACP 主会话摘要与已提交看板变化触发 `src/server/session-column-autoflow.ts`。开始监听后，对已登记的项目做一次补扫，未打开的项目只读持久快照并按无进程状态重建，不启动会话。按项目合并待处理卡片，与人工动作、输入接受和 Codex 误判纠偏共用按卡串行器。在看板锁内按当前卡实例、主会话和最新列重判，真实变化才提交、记账和广播。旧页面的自动跨列整板保存不能覆盖运行时位置。

- 已启动的 Backlog 卡归入进行中，主会话正常交棒或模态待答后归入 Review。退出码和静默时长本身不决定移列。Review 或 Validation 仅在卡片最后更新时间以来有距今不足五秒的有效持续活动时回进行中，单次输入接受仍走专门路径。
- 交接暂停、搁置、跨实例执行受阻、等待后台及中断均保持原列。解搁前的旧活动不重放。自动对账不执行结案、Git 操作或清理工作树。页面只发起明确的卡片动作并展示最新落点。

**per-card 动作的唯一实现在服务端 `taskCardAction.*`**（`src/trpc/task-card-action-api.ts`，契约与错误语义在 `src/core/api-contract.ts` 的 taskCardAction 一节）：启动（`startTaskCardAgentSessionMovingItIntoInProgress`）、移到 review（`moveTaskCardIntoReviewByHandingTurnToUser`）、进出 validation / in_progress 列内重排（`moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects`）、移入 Done（`moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree`）、从 Done 恢复（`restoreTaskCardFromDoneIntoReviewResumingAgentSession`）、永久删除（`permanentlyDeleteTaskCardsWithFullResourceCleanup`）、改字段（`updateTaskCardFieldValues`）、置顶（`setTaskPinboardPinStateOfTaskCard`）、Initiative 归属（`setTaskInitiativeMembershipOfTaskCard`），外加只读的 `readTaskCardWithBoardColumn`。统一任务视图（首页与 Focus View 左栏）、Focus View 焦点卡与 kanban CLI 都只调它们，不在浏览器里「改内存 board → 整板 saveState」、也不在 CLI 进程里编排停会话 / 删 worktree。新增卡片动作时直接加在 `taskCardAction.*`，不要再往浏览器 setBoard 路径上加。建卡仍使用浏览器整板保存路径（cf427 的「乐观插入 + 先落盘」，见下）。要点：

- 全部 workspace-scoped：作用于 `x-kanban-workspace-id` 指向的**任意**已注册项目，跨项目执行动作不切换浏览器当前项目。
- 形状统一：board 锁内对最新 board 做纯变更（`mutateWorkspaceState`，写成后广播 `workspace_state_updated` + `projects_updated`）→ 锁外复用 `runtimeApi` / `workspaceApi` 的起停会话与 ensure / 删 worktree。会话 / worktree 的执行期失败回传在响应的 outcome 字段里，不抛错。
- 同一张卡的生命周期命令经 `task-card-action-per-task-command-serializer.ts` 在进程内串行（防双击、防 done 与 start 交错）；改字段与置顶不排队。
- 哪种移列走哪个 procedure 由 `src/core/task-card-action-board-column-transitions.ts` 判定；启动请求由 `src/core/task-session-start-request-from-board-card.ts` 从卡片构造；字段合并规则在 `src/core/task-card-field-patch-resolution.ts`。
- 账本记账：带 CLI 声明头的请求沿用 `kanban_cli_task_*` 旧意图名、记成 CLI 行动者；页面请求用 `web_ui_task_card_action_*`，并把输入里浏览器声明的 `boardMutationInitiator` 合成为该卡的发起方标注（见 `task-card-action-task-mutation-intent-resolution.ts`）。浏览器侧的接线细节见下文 / web-ui 各 hook。
- 置顶动作统一直调 `taskCardAction.setTaskPinboardPinStateOfTaskCard`；部署版浏览器已迁移，旧 workspace 转发入口及其专用契约已移除。
- Initiative registry 是 runtime 级 `initiatives.json`，经 `projects.listInitiatives / createInitiative / updateInitiative / setInitiativeArchived` 管理；任务卡片只存 `taskInitiativeId`，归属动作走 `taskCardAction.setTaskInitiativeMembershipOfTaskCard`。Pinned 分组读取跨项目条目里的 Initiative 摘要，其他实例只读，不向成员继承置顶。
- 置顶可带 1 / 3 / 7 天 revisit；实际打开任务重新计时，到期保留并优先，不做后台自动清除。

**浏览器侧接线（2026-10-05）**：
- 唯一入口 `web-ui/src/state/task-card-action-commands-for-any-workspace.ts`（每个动作一个 `*ThroughRuntime`），编排在 `task-card-action-command-execution.ts`：同一张卡在三处只有一个在途命令（`stores/task-card-action-commands-in-flight-store.ts`，键带 workspace）→ 当前项目写 overlay → 发命令 → 按服务端的动作后快照核对期望（不符立即撤、字段 patch 换成服务端实际写下的值）→ 等广播回灌把 overlay 换成真相（5 秒兜底）；失败立即撤 overlay。
- **overlay 是硬约束**：浏览器执行命令时绝不改那份会被整板保存的 `board`，只写不持久化的 overlay（`stores/pending-task-card-command-board-overlay-store.ts` + 纯函数 `state/pending-task-card-command-board-overlay.ts`），App 渲染 `displayedBoard = apply(board, overlay)`。若浏览器先把乐观结果写进 board 并抢先保存，服务端命令会看到「卡已经在 Done」而跳过停会话 / 删 worktree。
- 其他项目（统一任务视图里其他项目的行动作、展开行、原地编辑 backlog 卡、Board Scope 往别的项目建卡）调同一组命令，只是不带 overlay（那个项目的 board 不在浏览器里，结果随 `projects_updated` 回来），见 `hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher.tsx`。
- 编辑器保存只发「表单值 ≠ 铺表单时的卡片」的字段（`hooks/task-editor-changed-task-card-field-value-patch.ts`），编辑期间别人改的、用户没动的字段不会被旧值顶掉；Save & Start 等保存命令结算后才启动。
- 建卡（含 Board Scope 往其他项目建卡）不走 taskCardAction：卡片由浏览器用 core 同一个纯函数算出、id 取 runtime 预分配池，经 `workspace.persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart` 落盘（cf427）；目标是其他项目时本页 board 不动。
- 浏览器 vs 服务端的回灌对账由 `use-workspace-sync` 的三方合并（cf427）负责：本地防抖保存与服务端命令的写入交错时，保存撞 CONFLICT → 取回 → 按基线 / 本地 / 远端三方合并后重放，命令写下的列与字段以远端为准。

The move-to-done "skip validation?" confirmation is centralized in `web-ui/src/hooks/use-board-interactions.ts` (`requestMoveToTrash` → `pendingMoveToDone` → `confirmMoveToDone`/`cancelMoveToDone`) with a single `SkipValidationConfirmDialog` rendered in `App.tsx`. Both the by-id handler used by board and sidebar cards and the selected-card handler used by the agent TUI bottom button funnel through it — do not reintroduce a per-view dialog. 例外只有 All projects 面板里**其他项目**的卡：那些卡不在当前项目的 board 里，由 `use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher.tsx` 挂自己的一份同款确认框（判据相同：从 Review / In Progress 直接进 Done 才确认）。

## 结构化聊天与退役边界

ACP 消息适配与会话状态仍由 ACP service 持有。共享消息展示与工具摘要位于 `src/agent-conversation/`；浏览器组件与 hooks 使用 `agent-conversation-*` 命名。历史 Cline 卡片可加载并显示退役提示，不加载 SDK 或自动恢复其会话。

## Configuration and Persistence

Different state lives in different places on purpose.

| State | Where it lives | Why |
| --- | --- | --- |
| selected agent, shortcuts, Kanban prompt templates | Kanban runtime config | these are Kanban preferences |
| per-project UI or workflow state | workspace state or project config | this is workspace-scoped product state |
| task runtime summaries | Kanban runtime memory and state stream | the board needs a lightweight product-shaped summary of current work |

One very important rule falls out of that table:

Do not put Cline provider secrets or OAuth tokens back into `runtime-config.ts`.

## The Home Sidebar Agent Surface

The home sidebar agent surface is one of the less obvious parts of the architecture.

It looks like a task panel, but it is not backed by a real task card and it does not create a task worktree. Instead, the system creates a synthetic home agent session id and runs a project-scoped session behind that identity.

That design is a deliberate compromise.

It lets the sidebar reuse the same runtime primitives that already exist for task-scoped chat and terminal panels, but without pretending the sidebar is a normal task with a prompt card and a worktree-backed lifecycle.

The current behavior is:

- 结构化会话使用共享聊天面板，CLI 会话使用终端面板
- when the selected sidebar agent is another provider, the sidebar renders a terminal panel
- the home session is keyed to the current workspace and relevant agent descriptor
- switching between Projects and Agent in the sidebar should not restart the session
- switching to a different project or materially different agent configuration should rotate the session

This is one of the places where the architecture still has a little intentional weirdness. It is not a first-class workspace-native session type yet, but it is now documented and contained.

## Main Flows

### Starting a CLI-backed task session

When the user starts a CLI task, the browser asks the runtime to start a task session. The runtime resolves the task cwd, chooses the right command, and starts a PTY-backed process inside the task worktree. As the process runs, the terminal runtime emits summary updates and terminal output. The runtime state hub then streams those updates back to the browser so the board and detail view stay live.

This is the "classic Kanban" path.

### 发送 ACP 聊天消息

详情与侧栏共用 `useAgentConversationChatRuntimeActions`、`AgentConversationChatPanel` 和任务消息 API。运行时将 ACP 消息交给对应 service；PTY 消息继续经过原生投递与接受确认。已退役身份在进入执行层之前被拒绝。

## Design Rules

These are the architectural rules that are most important to preserve.

- one concern should have one clear source of truth
- ACP SDK 只通过 ACP protocol boundary 接入
- keep `runtime-api.ts` as a coordinator, not a god file
- 已退役 Cline 的凭据与原始数据保留在原位置，不再读取或导入运行时配置
- prefer sharing runtime-aware hooks between detail view and sidebar instead of letting the two diverge
- treat the browser as a client of streamed runtime state, not the source of truth for long-running sessions
- when adding new agent behavior, prefer capability-oriented reasoning over sprinkling more `selectedAgentId === "cline"` checks
- because this feature area currently has zero users to migrate, prefer clean replacement over backward-compatibility scaffolding

## Enforced Boundaries

Some of the highest-value rules are enforced automatically by lint.

- in the browser app, `createWorkspaceTrpcClient` is reserved for the runtime query helpers
- the raw home agent session prefix should not be duplicated in app code

These rules are intentionally narrow. They exist to protect the seams that are easiest to accidentally erode.

## Deliberate Tradeoffs

Not everything is perfectly generalized, and that is okay. Some current tradeoffs are intentional.

- the home sidebar uses a synthetic session identity instead of a first-class workspace-native session type
- some agent-selection code still branches on `"cline"` directly, even though the long-term direction is more capability-based routing

The important thing is that these tradeoffs are now explicit. They are not random accidents spread through the codebase.

## Common Change Guide

When you are making a change, this table is often more useful than a file list.

| If you are changing... | Think about this first | Common mistake to avoid |
| --- | --- | --- |
| task startup for Claude Code, Codex, Cursor, Gemini, OpenCode, Droid, Kiro, or Kimi | the PTY runtime and agent launch path | accidentally adding special logic to the Cline path |
| live board updates | the runtime state hub and browser stream consumers | falling back to polling or duplicating summary logic |
| home sidebar agent behavior | the synthetic home session lifecycle | treating the sidebar like a normal task with a real worktree |
| new architectural boundaries | the existing lint rules and ownership model | adding a rule that is too broad and becomes a nuisance |

## What A New Engineer Should Expect

A new engineer opening this repo will probably notice a few things quickly:

- the backend is long-lived and stateful, not a thin stateless API server
- the browser is closer to a local control client than a traditional web app
- the task system, review system, and runtime system are tightly connected
- the architecture now favors clean ownership over compatibility glue because this area did not have legacy users to preserve

If you approach the code with those assumptions, the rest of the system starts to make sense much faster.
