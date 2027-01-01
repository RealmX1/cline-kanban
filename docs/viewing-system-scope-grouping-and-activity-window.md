# 统一任务视图（Viewing System）：项目范围 × 分组模式 × 时间窗

2026-12-01（be8dd）起，看板首页与 Focus View 左栏只有**一套**任务视图。原来的两条管线（单项目的 `KanbanBoard` 阶段列看板、All projects 的跨项目切换面板）合并进这一套，原因是：「范围」这个状态同时决定了取哪些项目和怎么分组，四种组合里有两种用不了；要在两条管线上各补一种，就得按组合分别适配。

现在项目范围与分组模式是两个**平行**的维度，各种组合由两个参数决定，不存在某个组合的专属代码。

## 铁律

- **范围只做过滤，分组只做分区，时间窗只作用于取景。** 任何组件、hook、选择器都不得按「范围 × 分组」组合分支。行上显示什么由条目事实决定；分区呈现只按分区 ID 查表（`web-ui/src/data/viewing-system-section-presentation.tsx`）。
- **唯一数据源是跨项目条目**（`RuntimeCrossProjectTaskSwitcherEntry`）。单项目范围不再读整板来画列表；浏览器里当前项目的 board 只用来展开完整卡片和执行卡片动作。
- 分组纯函数在 core（`src/core/viewing-system-task-section-grouping.ts`），浏览器和 CLI（`kanban task list --all-projects` 的分组查询）共用，不得两边各写一份。

## 管线

```
跨项目条目（广播 ∪ 扩展快照 ∪ 浏览器侧投影的远端整板）
  → 范围过滤（一组 workspaceId）
  → 视图级项目 / 设备排除集
  → 时间窗取景
  → 创建来源筛选
  → groupViewingSystemEntries（分区 + 区内排序）
  → 通用分区渲染器（首页横排列 / Focus View 竖排 / 手机竖排）
```

| 层 | 位置 |
| --- | --- |
| 数据源 | `web-ui/src/hooks/use-viewing-system-entry-source.ts`：本机项目取广播条目，非 7 天时间窗再并上扩展快照（只补广播取景之外的）；范围内、浏览器持有整板的远端项目（远端当前项目、同源组里其他设备的成员）在浏览器侧把整板投影成条目，覆盖目录里的同名条目；其他远端项目用目录条目（在线时约 10 秒一刷）。 |
| 取景与分组 | `selectViewingSystemEntriesWithinScopeAndActivityWindow`、`groupViewingSystemEntries`（`src/core/viewing-system-task-section-grouping.ts`） |
| 模型 | `web-ui/src/hooks/use-viewing-system-model.ts`：App 持有，经宿主 context 的 `viewingSystemModel` 下发给首页、Focus View 左栏和导航 |
| 渲染 | `ViewingSystemSectionBlock`（`web-ui/src/components/detail-panels/viewing-system-section-block.tsx`）、`ViewingSystemPanel`（Focus View 竖排）、`ViewingSystemHomePage`（首页） |

条目投影函数（`src/core/cross-project-task-switcher-entry-projection.ts`、`src/core/in-progress-task-detail-projection.ts`）在 core，服务端广播与浏览器侧投影远端整板用的是同一份。整板与会话摘要里没有的运行时事实（最后打开、正在启动、等待所属后台工作）由浏览器侧投影从目录里同一代次的条目承接。等待所属后台工作还要求整板里的会话摘要仍是 agent 持有回合且 park 着：已恢复运行的不套用旧状态。条目里没有能区分「哪一轮 park」的字段，目录刷新之前又换了一轮 park 的，最多沿用旧状态一个目录刷新周期（≤10 秒）。

「已迁出」推断（接续卡已激活的来源卡）看的是**取景之前**的全部条目：接续卡被范围、项目 / 设备筛选或时间窗排除时，来源卡仍只出现在「已迁出」。缓存倒计时只附给「等人回复」的条目（搁置、已迁出、自动恢复等待、所属后台工作等待的不附），与 Action 分组的 Cache warm 归属同一判据。

## 维度一：项目范围

`selectedBoardOrSingleProjectScope`（`use-selected-board-or-single-project-scope.ts`）只决定取哪些项目：

- `board_scope_all_projects`：全部已登记项目（含配对设备上的远端项目）。
- `single_project_scope`：当前项目**所在的同源组**，即同一 git 仓库在本机与其他设备上的全部成员（`utils/same-repository-projects-across-kanban-instances.ts`）。打开同源组里另一台设备的卡只换当前项目，范围不变，面板不翻转。

范围的入口与语义不变（顶栏切换器、`⌘⇧E`、Layers 按钮、数字槽热键、打开 git history / findings 时强制单项目），见 `docs/context-board-scope-all-projects-and-single-project-scope.md`。

## 维度二：分组模式

`ViewingSystemGroupingMode`：

- `task_stage_grouping`：Pinned（副本）| Backlog | In Progress | Review | Validation | Done | Shelved | 已迁出（`In Progress` / `Review` / `Validation` 分区头按需附加运行数与中断数）。
- `action_grouping`：Pinned（副本）| Running（活跃在前，超过 15 分钟无有效推进且无合法后台等待者沉底标静默）| 等待自动恢复 | 等待所属后台工作 | Interrupted（工作中途被打断 / 出错，不进 Review 与 Cache warm）| Cache warm · your turn | Recent | Shelved | 已迁出。

- `topic_grouping` 在 Pinned 和 Shelved 之间按具体工作目标列出话题。主话题只列一次，未归组置底。组头按最近推进排列，成员可切换时间排序。选中名称在右侧原地放大，箭头只折叠列表。手机从组头进入地图。点任务标题进入工作台，点省略号可查看判断依据、设置主次话题、排除或恢复自动归组。

三种分组共用以下规则。

- **Pinned 是副本分区**（`membership: "copy_of_main_rows"`），不独占；任务同时出现在它的主分区里。点 Pinned 行打开任务，并把主分区里那一行滚进视野、脉冲高亮。Pinned 内按 Initiative 分组，组头显示成员与 revisit 到期数；扁平显示顺序仍是导航、定位和顺序锁的唯一事实。
- **Initiative 是跨 project 的单父结构容器**，不是可执行 Task：卡片可选 `taskInitiativeId`，无独立 Stage、会话或 worktree。runtime 级 registry 支持创建、改名、目标描述、归档 / 恢复；归档保留归属且不能接新分配。首版只组织 Pinned，不给 Initiative 独立置顶或向成员继承关注；其他实例只读所属 runtime 给出的摘要。
- **Shelved 独占**，优先于原 Stage 与 Pinned；保留真实 Stage（`docs/task-shelving-state-and-display-groups.md`）。
- **已迁出**（`peer_moved_out`）是独立的独占分区，排在 Shelved 之后，默认收起，空时隐藏。「接续卡已激活时，来源卡按已迁出处理」的判据（`collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey`）在 core，三种分组共用。这个分区里的行都按只读墓碑显示与打开（不显示运行与未读角标、不给置顶），包括卡上还没写 released 的推断来源卡：行点击、Alt+↑/↓ 与移入 Validation 后的邻项接续都经 `openViewingSystemRowAsFocusedTask` 以 `read_only_task_detail` 意图打开详情；不带意图的入口（访问历史、搜索）由打开入口查 App 算出的「只以已迁出出现」代次集合，同样打开只读详情，不按整板上的 Backlog 卡开编辑器。
- Action 分组使用 `assignCrossProjectTaskSwitcherSections`（`docs/context-cross-project-recently-active-task-switcher.md`）。Claude 首启时若需人工确认目录信任，主卡在 Interrupted 显示「等待目录信任确认」。会话仍在线，打开终端即可处理，确认后随实际会话进展恢复分组。确认前退出则提示目录信任未完成。普通待输入任务不受影响。

分组纯函数与渲染器保持完全正交（不含范围 × 分组分支）；仅分组偏好按项目范围分别记忆（All projects 默认 `action_grouping`，单项目默认 `task_stage_grouping`，对应键 `ViewingSystemGroupingModeAllProjects` / `ViewingSystemGroupingModeSingleProject`，各自在 sessionStorage 按标签页独立持久化，localStorage 作新标签页默认值，并兼容旧键 `ViewingSystemGroupingMode` 的迁移读入）。

### Interrupted 的原因与历史空闲回收

悬停或聚焦任务卡上的原因标签可以查看本轮详情、发生时刻、退出码和可复制的脱敏错误原文。点击或轻触标签可固定详情，按 Esc 或点击外部关闭。详情里的告警历史按任务展示，可能含其他会话。标签仅解释当前主会话。

旧版在回收已交棒的 PTY 时，可能把 143、129 写成会话出错。统一视图和 CLI 分组只对修复提交 96ac12ecb 之前的旧记录做展示纠偏。主会话同代宽限期回收成功、当前回合有可信交棒和进程待命记录、后续无冲突证据时，显示中性「已回收」，继续按原时间窗、置顶和阶段展示。回收不完整或缺少交棒证据时，保留「回收异常」或「回收待核实」。原始会话、自动评审、Cache warm 和移列判据不变。

资源回收失败与任务执行失败分别判断。已正常交棒的任务如有残留进程，卡片单独提示「回收异常」，保持原来的分组。

常驻摘要只传结构化分类和详情定位信息。展开时通过 `runtime.getTaskInterruptionDetails` 向所属实例按需取证，核对卡片创建时间、当前主会话、进程代次和回合。诊断只用于展示，不能决定分组。原文缺失、过期、无法安全提取、设备不支持或不可达时，保留已知信息，不用其他轮次的错误补齐。

## 话题库与关系图

全项目、所有历史任务和搁置卡共同参与归组。未启用模型时用中英文分词、词频和直接关系给出本地建议。每张卡最多两个次话题，地图只画一个节点。轮廓表示话题覆盖范围，箭头沿关系主语指向锚点，静音或失效的关系不显示。操作类连线默认关闭。拖动只影响布局。切换筛选和时间窗沿用全库坐标。话题不写回标题、Initiative、阶段或关系账本。

从地图的「归组设置」主动开启 AI 后，运行时每分钟检查变化，至多每批 30 张，使用辅助 AI 的「任务话题」路由。仅把标题、最多 120 字概况、项目名、关系类型与方向、批内索引和话题摘要交给模型。阶段、活跃状态和筛选变化不触发模型重算。调用失败保留上次判断，新任务仍可显示本地建议。人工选择独立保存，恢复自动后采用自动结果。

默认由本机管理。跨设备共享需要双向配对和授权。参与端选固定主机，主机勾选参与端，双方保存后在主机开启 AI。主机从参与端读取轻量材料，参与端只能读取本机与主机的归属和关系，纠正另需操作权限。主机离线时显示最近快照和时间，暂停写入，不自动更换主机。撤销授权或解除配对使旧缓存失效。任务身份含设备、原项目、任务号和创建时刻，认领双方交接记录一致时继承原归属。独立话题库保存在运行时目录下的 `peer-kanban-instance-access/task-topics.json`。

## Initiative 与 revisit

- Initiative 元数据在 runtime 级 `initiatives.json`，任务归属在卡片上随项目迁移；永久删除卡片不会留下需要另清的成员引用。归属变更走 `taskCardAction.setTaskInitiativeMembershipOfTaskCard`，带 incarnation，旧整板快照不能抹掉 runtime 最新归属。
- 新置顶默认 3 天 revisit，可选 1 / 7 天或永久关注；旧置顶缺少 `taskPinboardPinRevisitWithinMs`，保持永久关注。`max(置顶时刻, lastOpenedByUserAt)` 是本轮关注起点，实际打开任务重新计时，hover 和 agent 活动不算。
- revisit 到期只提高可见性：Pinned 行与所属 Initiative 显示到期信息并优先排序，**不自动清除、不自动搁置、不改 Stage、未读或任务内容时间**。它不是硬 deadline 或系统通知。
- Initiative 组按最早到期排序，组内到期任务优先；无归属任务在 `No initiative`，解析不到的归属明确标为 unavailable，不混入无归属。

## 时间窗与排序

- **时间窗**（`ViewingSystemActivityWindow`）：`last_7_days`（默认）/ `last_30_days` / `all_time`，各分组通用，取代原 Recent 的「Show older」。置顶、搁置、agent 回合中、正在启动的任务无条件进入取景。非 7 天时按需拉扩展快照 `projects.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon`（不扩大广播），按时间窗及本机和远端成员建立请求键，每 30 秒刷新。可达的远端成员用独立的 `remoteWorkspaceIds`，运行时按实例分发仅含裸 ID 的请求，不递归转发。`workspaceIds` 只与本机索引做精确匹配，限定 ID（`<实例>~<ws>`）直接忽略。View 控件显示快照的加载与重试状态。
- Action 分组里 Recent 内部那层时间窗判断保留：窗口外的置顶任务只出现在 Pinned，不落进 Recent。
- **排序**（`timeOrderedSectionOrderingMode`）：默认 `most_recent_conversation_progress_only`（按对话推进倒序；没有推进记录的排末尾，其间按 Description 更新时间倒序；最后按 `(workspaceId, taskId)` 稳定兜底），可切到 `Recently touched`。作用于 Stage 各阶段、话题成员与 Action 的 Recent；Running、Cache warm、Pinned、Shelved 保持各自的语义排序。存储键是新的 `kanban.viewing-system-time-ordered-section-ordering-mode.v1`，旧 Recent 排序键退役、不迁移。

## 视图级项目 / 设备筛选

合并了原 Recent 的项目多选与 9256f 合成看板的设备筛选，作用于**所有**分区（含 Running、Cache warm）。

- 所有项目范围下按合成项目选，可细到某台设备；单项目范围下就是同源组各设备的 chip。范围内只有一个成员时隐藏。
- 存的是**排除集**（`kanban.viewing-system-excluded-workspace-ids.v1`，JSON 数组），所以新项目、新设备默认可见，过时 ID 无害。排除集会把范围内成员全部隐藏时忽略筛选，UI 也不允许隐藏最后一个。
- 远端成员的读取状态（读取中、失败显示上一份、只读）沿用 9256f 设备 chip 的展示。

## 创建来源筛选

「来源」与 Projects 并列，默认全选。勾选多个来源时，显示符合其中任意一项的任务。点行末「仅此」可单独选中该项，至少保留一个来源。点「全部来源」恢复全选。所有项目与单项目、首页与 Focus View 共用这一选择。刷新保留，已打开的标签页互不影响。旧的「仅手动创建」偏好自动沿用。搜索和直接打开任务仍可访问筛选外的卡。

- 按[任务创始来源](task-creation-origin-metadata.md)中的创建者分为手动创建、任务内 Agent、独立会话 Agent、侧边栏 Agent、系统组件、浏览器自动化、来源不明。手动创建包含手动分出、提交 Bug 和其他设备的人工建卡，不区分个人账号。任务终端内手敲 CLI 归任务内 Agent。无上下文的 CLI、无法判定或未记录的任务归来源不明。
- 全选不额外查询。其余选择与手动角标共用 `workUnit.getTaskCreatorCategories`，按项目批量传入任务号、创建时间和 `includeSources: true`，返回与请求同序的来源，并保留旧版手动判定。切换来源复用已读结果。新卡或认领卡短暂等待后补查一次，仍无记录的归入来源不明，刷新页面可重新读取。单个项目读取失败会暂停该项目后续批次。离线和读取失败单独提示，不归入来源不明。对端未更新到支持来源筛选的版本时，即使已有手动角标，选「仅手动」（手动创建 → 仅此）也会提示读取失败并隐藏该设备的卡。恢复全选即可看到，更新对端后可重试。话题分组也使用筛选后的条目。
- 筛选在分组前生效，覆盖置顶、搁置与运行中等分区。全选时首页待审数沿用项目总计。部分选中时标注 filtered，按当前时间窗内筛选后的非搁置、非迁出任务计算，含仍在 In Progress 但已交还用户待审的任务。

## 分区展开、顺序锁与导航

- 展开态按分区 ID 统一持久化（`kanban.viewing-system-section-expanded-overrides.v1`），首页列与 Focus View 竖排共用；旧的 Pinned / Running / Shelved 展开键一次性迁移过来。缺省见分区呈现声明（Running、Done、Shelved、已迁出默认收起）。
- **显示顺序锁**：按住 Option 连续切换、或指针停在列表内时，按时间排序的分区以及 Pinned 的 Initiative / revisit 动态顺序冻结：新条目追加到末尾的 `New during lock` 临时组，失效的立即移除；松开 Option、指针离开、失焦、页面隐藏或视图参数变化后恢复实时分组与排序。锁定期间组归属也冻结，扁平导航与实际渲染共用同一顺序。松开 Option、指针离开、失焦、页面隐藏或视图参数变化后恢复实时排序。锁的配置键用范围身份（不是成员列表），成员上下线不解锁。范围身份优先取可见同源组的分组键；可见成员只剩当前项目时，再看不剔除不可用项目的分组（同源组另一台设备掉线不算换范围），两边都只有它自己时才是 `project:<id>`。
- **相邻任务热键** `Option/Alt + ↑/↓` 按可见分区的显示顺序循环（`use-viewing-system-focus-view-adjacent-task-keyboard-navigation.ts`），两种范围、两种分组同一条规则；Backlog 行打开编辑器，不参与。
- **移入 Validation 后**：焦点接到它在**同一分区**的邻项（下一项，没有就上一项），Stage 分组是同阶段，Action 分组是同分区（`use-viewing-system-same-section-neighbor-focus-navigation-after-validation-move.ts`）；不接管时焦点留在原任务上。

## 草稿与刚发出的卡

顶部「草稿 N / 刚发出」按钮列出各项目没发的草稿和最近发过消息的卡，有意不受范围、分组和时间窗影响。归属与同步规则见 `docs/task-message-drafts-and-long-message-composer.md`。

## 多选发起

Backlog 行可勾选，或 Shift / ⌘ / Ctrl 点击，在范围内跨项目、跨设备选择，底部操作条加按设备分组的确认框（`use-backlog-task-card-batch-start-selection-state.ts`）。选择键为 `(workspaceId, taskId)`，代次取条目的 `createdAt`。当前项目的卡走批量启动，其他项目与设备的卡逐张经 runtime 启动。只读、离线、迁移中、搁置的卡不可选。只出现在 Pinned 分区的 Backlog 卡（Action 分组的 Recent 默认不列 Backlog、时间窗外的置顶卡）也可选。确认时当前项目的卡再按整板复核，其他项目与设备的卡启动前读一次所属项目的卡复核：确认期间已被搁置、进入迁移围栏或换成同号新卡的跳过（单卡启动会解除 Backlog 卡的搁置）。

## 已退役（2026-12-01）

- 单项目 `KanbanBoard` 管线：拖放与列内手动排序、程序化移卡动画、列宽与列折叠偏好、看板 Pinned 横条、Focus View 阶段列表与 `StageHeaderRails`、单项目相邻热键。跨阶段移动、启动、搁置由卡片 hover 动作承担：Start（Backlog→In Progress）、Move to review（In Progress→Review 交还回合）、Move to validation（Review→Validation）、Move back to review（Validation→Review，原本只有拖放能做，与 Move to review 共用同一个按来源列分派的 handler）、结案（Review / Validation→Done）、重新打开（Done→Review）。原来只能拖放的 In Progress→Validation / Done 改为先移到 Review 再操作。
- 9256f 的同源合成看板：复合 ID `same-repository-sibling:*`、兄弟卡组件、按成员换算拖放、两种合成排序、设备筛选控件、跨设备在途冻结列表。同源分组工具、设备标识、成员整板读取（改作数据源）保留。
- 阶段批量动作的 UI 与热键：Start all ready backlog（按钮、⌘⇧B、确认框）、Clear done、Done 折叠头上的「重新打开最近结案」（Done 行的卡片动作仍可逐张重新打开）。AI 接口沿用 CLI：`kanban task list --column backlog` + `kanban task start --task-id`、`kanban task delete --column done`。⌘⇧B 不再拦截。
- git 元数据探测范围不再随范围变化：两种范围都只声明焦点任务，行上的 git 状态走按需轮询。
- PDV 旧锚点由新锚点承接（`resolveRetiredVerificationAnchorKeySuccessors`）：`board-column:<id>` → 同名 Stage 分区，Action 分组下没有阶段分区时落到 View 控件（在那里切到 Stage 分组）；`same-repository-merged-board-view-controls` → 项目 / 设备筛选，筛选隐藏时落到 View 控件；`board-task-card:<taskId>` → 任一项目里同号任务的主行。

## 已知边界与后续

- 当前项目的行要等广播回来（不到 1 秒）才换分区；在线远端非成员项目的行最多滞后约 10 秒。后续：当前项目条目叠加乐观 overlay。
- 由所属运行时根据主会话自动移列，未打开的项目也会在启动时补扫。Stage 分组随最新看板落位更新。
- 远端成员整板仍由浏览器轮询读取，后续改由 hub 推送「附加观看的 workspace」。
- 多选发起的复核只能把「确认期间被别处搁置」的竞态缩到一次往返：服务端的单卡启动对 Backlog 搁置卡一律解除搁置后启动，没有「搁置则拒绝」的启动条件。后续：给启动请求加该条件（跨实例转发要先经对端预检声明支持）。
- 范围身份在「同设备另有失效的同仓库克隆、且同源组的另一台设备也不可用」时会退成 `project:<id>`，多选与顺序锁随之重置一次。
- 30 天 / 全部时间窗的扩展快照只查本机项目。浏览器持有整板的远端项目（远端当前项目、单项目范围里同源组的其他设备成员）不受影响；All 范围里其他在线远端项目只有目录条目，仍是对端的 7 天取景，比它更早的卡在这两档里看不到。后续：扩展快照经对端转发，或由 hub 推送附加观看的 workspace。
- 扩展快照按拉取时刻剔除广播取景范围内的条目；一张卡恰好在两次拉取之间滑出 7 天窗时，最多约 30 秒两边都不显示，下一次 tick 自动补上。
- 默认 7 天时间窗会把单项目里闲置的旧卡藏起来，需要时用 View 控件切到 30 天或全部。
