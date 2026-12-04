# Board Scope（All projects）与单项目范围 — Domain Language

本 context 收录「整个看板 vs 单个项目」这一对范围的领域术语。整个 Kanban 看板（所有 project/repository）可以当成一个作用域来看，与「一次看一个 project」相对。

2026-12-01 起范围**只决定取哪些项目的任务**：首页与 Focus View 左栏在两种范围下都是同一套统一任务视图，分组方式（Stage / Action）是与范围平行的另一维，见 `docs/viewing-system-scope-grouping-and-activity-window.md`。

## Language

**Board Scope（看板作用域）**：
整个 Kanban 看板这一层级，即跨所有 project/repository 的汇总视角。
用户在顶栏项目切换器的首行「All projects」选中它，与选具体项目互斥（见 `web-ui/src/hooks/use-selected-board-or-single-project-scope.ts`）。此外还有三个入口：顶栏 Layers 按钮、⌘⇧E（非 mac 为 Ctrl+Shift+E），以及重载 / 新开标签页时恢复。
选中后统一任务视图取全部已登记项目（含配对设备上的远端项目）的任务；首页与 Focus View 左栏的呈现不因范围改变。

范围每个标签页各存一份（sessionStorage，重载与 Chrome 丢弃后恢复都保留）。localStorage 只记「最后一次选的」，用作新开标签页的默认值。
_Avoid_: global scope, workspace scope（workspace 已专指单个 project）

**Project Scope（项目作用域）**：
单个 project，即单个 git repository 的层级（一个 `workspaceId`）。
_Avoid_: repo view, workspace（歧义）

**Single Project Scope（单项目范围）**：
当前项目**所在的同源组**：同一 git 仓库在本机与其他设备上的全部成员（9256f 的同源项目，`web-ui/src/utils/same-repository-projects-across-kanban-instances.ts`）。打开同源组里另一台设备的卡只换当前项目，范围不变。
_Avoid_: project board（单项目的阶段列看板已退役）

**Viewing System Home Page（统一任务视图首页）**：
没有聚焦任务时的首页（`web-ui/src/components/viewing-system-home-page.tsx`），两种范围同一个组件：把当前分组的分区横排成列，每列独立滚动；行与 hover 原地展开的完整卡片和 Focus View 左栏同款。页头是范围名与「N projects · X live · Y awaiting you」，右侧是 View 控件与「Create task (c)」。移动端放不下多列，直接渲染竖排面板。
_Avoid_: Board Scope Home Page Section Columns Board（2026-10-12 → 2026-12-01 只服务 All projects 的旧名）、Board Overview、Stage-First Overview（更早的旧首页，见下）

**Task Creation Target Project（建卡目标项目）**：
新卡要落到哪个 Project Scope。
- 单项目范围里它恒为当前项目，建卡框不显示这个字段。
- Board Scope 里建卡框多一个「Project」选择器（`web-ui/src/components/task-creation-target-project-field.tsx`）。默认取上下文项目：跨项目打开在途时是目标项目，否则是当前项目。不跨次记忆「上次所用」，免得建错仓库（`EXPERIMENT_NODE`）。同一次对话框里「Create more」保留所选。
- 目标是其他项目时，卡不进本页 board：同一个纯函数算卡，取那个项目的 runtime 预分配 id，经同一个 persist 端点落盘，不切项目。分支列表、默认 base ref、记住的终端模型都跟着目标项目走。
- 入口：热键 `c`、跨项目切换面板顶部与 All projects 首页页头的「Create task (c)」。
- 编辑其他项目的卡时，同一字段显示为只读标签（卡不能换项目）。
_Avoid_: destination repo, target workspace（workspace 已专指单个 project 的运行时作用域，这里说的是用户选的项目）

**Stage（阶段）**：
任务在看板流程中的列位置：`in_progress` / `review` / `validation` / `done`（`done` 是内部 `trash` 列的展示名）。
_Avoid_: column, status

## 已退役：单项目阶段列看板（→ 2026-12-01）

单项目范围的首页曾是 `KanbanBoard` 阶段列看板（拖放、列宽与折叠、Pinned 横条），Focus View 左栏是阶段竖列表；9256f 又在上面叠了同源合成看板。它们与 All projects 的分区视图是两套管线，由统一任务视图取代，Stage 分组即原阶段列的等价物。退役清单与 PDV 旧锚点的承接见 `docs/viewing-system-scope-grouping-and-activity-window.md`。

## 已退役：Stage-First Overview（2026-07-05 → 2026-10-12）

Board Scope 首页曾是 Cross-Repository Stage-First Overview（页头 "Board Overview"），层级为 Stage → Repository → Task。
- In-Progress 按列归属取成员，再按「`turnOwner=agent` 且 5 分钟内有 PTY 输出」二分为 Active / Stale；
- Review / Validation / Done 只给计数。

它与 Focus View 左栏的切换面板是同一范围的两套模型（一套按列，一套按会话 facet），而且缺置顶、缓存倒计时、未读交接、Recent、backlog、卡片动作、git 元数据与 hover 展开。因此由上面的分区列看板取代，决策记录见 `docs/adr/0001-stage-first-overview-uses-raw-column-membership.md`（已 Superseded）。

服务端 `RuntimeProjectSummary.rawColumnTaskCounts` 原本只供它的 stage 计数使用，现在已没有前端消费者。为兼容旧 bundle，契约暂不删，后续可删。`inProgressTaskDetails` 仍被顶栏切换器的 live 计数（`deriveLiveAgentTaskCount`）消费。
