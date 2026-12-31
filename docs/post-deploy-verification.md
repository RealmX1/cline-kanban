# Post-Deploy Verification（部署后验证）

部署后，在真实运行实例上核对「只有部署后才验得到」的断言（真实 UI 交互、跨重启持久化、server ↔ web 实时链路、CLI ↔ live server、dist 构建差异等）。断言由 agent 在任务收尾时用 skill `cline-kanban-post-deploy-verification-authoring` 注册。部署由 skill `cline-kanban-local-deploy` 的 `kanban deployment record` 记录。

与端到端测试的区别：PDV 是**一次性验收**，在自然使用中逐步完成，严谨性不如 E2E，也不是每次都重跑的回归测试。

目前只有 cline-kanban 本身会记录部署，所以下文的机制实际只作用于 cline-kanban。机制本身按 workspace 设计，判据键始终是 `(workspaceId, taskId)`。

## 数据与文件（都在 `~/.cline/kanban/`）

| 文件 | 内容 |
|---|---|
| `last-deployed-source-commit.json` | 部署标记（全局单文件；多个项目都记录部署时会互相覆盖基线，现状如此） |
| `post-deploy-verification-state.json` | 部署组：活跃组 + 最多 20 个已折叠的历史组 |
| `authored-verification-definitions.json` | agent 注册的验证定义（部署前注册，建组和对账时合并进组） |
| `verifications/<verificationId>/` | 自动脚本与 fixture 资产 |
| `post-deploy-verification-deferred-natural-usage-observation-records.json` | 待在自然使用中观察的记录（见下） |

契约在 `src/core/api-contract.ts` 的 Deployment / Post-Deploy Verification 一节。移入 Done 结案的请求侧契约在 `src/core/post-deploy-verification-done-entry-closure-contract.ts`，由 api-contract 统一转出。

**持久化约束**：任务条目的新字段一律是可选字段，已有枚举不加新值。回滚到旧 binary 时，旧版解析新文件只会丢掉新字段，不会把整个文件判成损坏而隔离。结案原因的权威记录在只追加的关系账本里，待观察记录在独立文件里，都不怕状态文件被旧版改写。

## 按部署归属分三区

`src/deployment/task-deployment-attribution-from-commit-integration-provenance.ts`

每个任务的提交来历（`task-commit-integration-provenance.json`，含 sha 和 stable patch-id，worktree 删除后仍保留）与部署区间 `previousDeployedSourceCommit..deployedSourceCommit` 做一对一匹配：先 exact SHA，再 patch-id。匹配器与 dd2db 共享落地判据是同一个。

| 区 | 判据 | 面板 |
|---|---|---|
| `task_commits_included_in_this_deployment_delta` | 提交命中本次部署区间 | 置顶展开 |
| `task_commits_deployed_only_in_earlier_deployments_awaiting_verification` | 命中更早的保留部署区间，或提交是已部署 commit 的祖先（早于保留记录） | 折叠，可批量带原因结案 |
| `task_commits_not_yet_deployed_or_task_unattributable` | 提交还没进已部署 commit，或没有来历可依（原因见 `taskDeploymentUnattributableReason`） | 折叠，可批量带原因结案 |

提交来历功能上线前的老任务没有来历记录，会落在第三区，原因为 `no_task_commit_integration_provenance_entry`。

**纳入规则**（`kanban deployment record`，`src/commands/deployment-record-with-task-deployment-attribution.ts`）：

- Validation 列的卡；
- 上一活跃组里仍在等核对、且仍在看板上（不在 Done / backlog）的任务。这些任务连同勾选进度、脚本结果一起延续进新组，旧组里的副本标 `carriedForwardIntoDeploymentId`；
- 其他列里提交命中本次区间的任务：review / in_progress 纳入核对，Done 只作「本次部署还包含」的只读展示。

**运行时对账**由看板提交和后台扫描驱动。状态、概览、详情查询只读快照。看板提交后，运行时在看板锁外按项目处理列变化，按任务创建时间匹配账本中的已提交变更。部署后短暂进入 Validation 再退回 Review 或 In Progress 仍需核对。授权前会在状态锁内重新选取活跃组、核对任务实例并刷新目标清单。普通确认 token 只用于确认握手，只有已核验的在途授权冻结定义。读取关键数据失败时需重试。

运行时启动即扫描保留部署组，此后每 30 秒单飞执行，关闭时等待在途扫描结束。仅有折叠组的项目也能恢复在途结案。看板缺失或读取失败会跳过该项目，保留记录。门禁授权和 CLI 单独留下的授权分别等待 30 秒和 60 秒，锁内按当前清单核验并消费授权。账本和清理只在首次结案后尽力执行，结案落盘后、执行前崩溃仍可能漏执行。脚本执行另由原有监督机制恢复。

新登记的部署组记录任务创建时间。旧条目缺少创建时间时，部署后创建的同号卡不会继承旧勾选或授权。同一组中旧实例已结案时，磁盘上的 `supersededClosedTasks` 随原组保留其结案快照，以便补写待观察记录。面板仍只显示当前副本。

周期对账还会执行以下操作

- 补算归属：尚未计算的，以及第三区里每 10 分钟重算一次的；
- 合并晚于建组注册的 authored 定义（每轮只读一次定义文件）；
- 同一 verificationId 重注册（reconcile 模式）时刷新已有项的定义；旧勾选与脚本结果只在仍能证明新定义时保留：kind 变了、自动项的 `script` 变了、引导项的 `steps` / `expectedObservation` 变了，都清回未核对（record 延续进新组时同一规则）；
- 建组和合并清单时不再添加通用手工验证项。按固定 ID 和来源移除旧版未勾的占位项「在已部署 build 上手工验证」，保留已勾的占位项、同名自定义项和具体断言。

空清单不计入待核对数和历史核对进度，驾驶舱不生成核验条目。卡片仍可延续到新部署、添加自定义项和接收晚登记的定义。结案前可以把唯一的自定义项删回空清单。结案后清单只读。清单为空不会触发自动结案。移入 Done 前会刷新清单，补登记的未勾项同样受门禁约束。

## 结案记录

`src/deployment/post-deploy-verification-closure-application.ts` 是结案的唯一写法。

- **无核对项**。空清单移入 Done 无需原因，结局为 `no_checklist_items`。只记录结案时间，不写 `verifiedAt`，不发通过或带原因结案事件。为兼容旧版回滚，磁盘上的在途授权和结案记录沿用原有的未验证结案枚举，原因列表为空。运行时读取空清单时将这种组合还原为「无核对项」。CLI 的 `verification-summary` 用 `closedWithoutChecklistItemsCount` 单列这类结案。
- **非空且全部勾选**。结局 `all_checklist_items_checked`，写 `verifiedAt`，账本事件 `post_deploy_verification_passed_observed`（「PDV 通过」）。
- **有未勾项**：每个未勾项都必须带原因，结局 `closed_into_done_with_unchecked_items_reasoned`，**不写 `verifiedAt`**，账本事件为 `post_deploy_verification_closed_into_done_with_unchecked_items_reasoned_observed`。它不是「通过」，门条件 4 不认它。

原因码（`runtimePostDeployVerificationUncheckedChecklistItemClosureReasonCodeSchema`）：

| 原因码 | 含义 |
|---|---|
| `manual_reproduction_cost_exceeds_verification_value` | 手工复现过于繁琐，成本与收益不相称 |
| `trigger_condition_random_or_rare_so_deferred_to_natural_usage_observation` | 触发时机随机或罕见，转为在自然使用中观察 |
| `assertion_already_covered_by_other_verification_evidence` | 已由其他途径覆盖 |
| `assertion_obsolete_because_verified_behavior_changed_or_removed` | 断言已过时 |
| `custom_reason_described_in_reason_text` | 自定义，必须填写原因文本 |

选「转为在自然使用中观察」时：

- 该项生成一条持久的待观察记录（`awaiting_natural_usage_observation`），带断言、guidance / anchor、失败特征、脚本快照和资产目录；
- 记录在状态锁外写入，结案里先记下了它的 id。写入失败只告警，之后每轮后台扫描都会按保留的部署组里的结案快照补写缺失的记录（按 id 幂等）。所以记录不做物理删除，终态用状态字段表达；
- 结案时**不清理**它的资产、不注销它的定义；
- 这些记录是将来 pipeline 的输入，设计见 `docs/post-deploy-verification-natural-usage-observation-pipeline-design.md`。

只读查看：`kanban deployment deferred-observations [--project-path <p>]`，或 tRPC `deployment.listDeferredNaturalUsageObservationRecords`。

## 门禁：所有进 Done 的入口统一拦截

`src/deployment/post-deploy-verification-done-entry-gate.ts`

**受门禁**：任务在该 workspace 的活跃部署组里，且仍在等核对，即未结案、未移除、不是只读展示、没被延续走。

### 浏览器人工结案：先核对，再填写剩余原因

主看板、Focus View（包括 Validation 阶段）、详情底栏、拖拽和跨项目卡片上的普通 Done 动作，遇到未完成的 PDV 时先打开「移入 Done 前核对」。弹窗复用 PDV 面板的真实任务卡和默认展开的完整清单，可直接勾选人工项、运行脚本、查看运行结果和维护自定义项。脚本项的通过状态仍由运行结果决定。

保存或运行进行中不能继续结案。点击继续时重新读取服务端状态：全勾后按现有确认规则移入 Done；仍有未勾项才打开「带原因移入 Done」。原因表单可以返回核对，已填写的原因在本次流程中保留；取消只结束本次结案，已保存的核对结果保留，卡片留在原列。来源列或部署变化时重新核对，不沿用旧确认。

「定位并核对」期间暂时收起模态弹窗，将操作空间让给真实界面和引导浮层，观察结束后恢复核对。核对弹窗里的任务卡 Done 按钮继续当前流程，不递归打开弹窗。其他项目的读写绑定任务所属 workspace，不改变顶栏 PDV 面板的项目绑定。

PDV 面板里显式的「带原因移入 Done」和批量带原因结案仍直接进入原因表单。自动流转遇到未完成项只提示，不自动打开交互弹窗。无待核对 PDV 或已全勾的任务继续沿用原完成流程。

**主路径**：`taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree`。看板按钮、拖拽、Focus View、详情底栏、PDV 面板、跨项目切换面板、`kanban task done`、`kanban deployment verification-*` 都走这条路，执行顺序如下：

1. **授权**：清单为空、全勾，或请求的 `postDeployVerificationDoneEntryClosure` 覆盖全部未勾项，就放行并写下在途授权。否则抛 `PRECONDITION_FAILED`，message 以 `POST_DEPLOY_VERIFICATION_DONE_ENTRY_REQUIRES_UNCHECKED_ITEM_CLOSURE_REASONS:` 开头；浏览器普通 Done 入口据此刷新并进入核对阶段，已有结案流程由其调用方处理拒绝。任务此刻带着 CLI 在途完成记录（`kanban deployment verification-*` 移列前写下）时，授权的完成路径记为 `kanban_cli_post_deploy_verification_completion_verb`、`--force` 标记取自该记录，由服务端推导，不靠客户端自报。
2. **移列**。失败则撤销授权。
3. **结案**：写结案记录、记账本、写待观察记录、清理资产。结案写盘失败不回滚移列，runtime 对账在 30 秒宽限后按在途授权补完。

**结案按当时的 checklist 重新核验**：授权写下后 checklist 仍可能被勾选、取消、增项或被脚本重跑改写。所以结案（含对账补完）在状态锁内重新判定：空清单记为无核对项，非空全勾才记为通过。授权里的原因覆盖全部当前未勾项时，带原因结案。若仍有未说明原因的未勾项，不冒充通过，也不替用户编原因，按「未经结案进 Done」标 `moved_out_manually` 并告警。CLI 在途完成记录同样处理，否则卡已在 Done、记录永远清不掉。

**兜底**：整板保存（浏览器 `saveState`，包括没刷新的旧 bundle）不经过主路径。`src/state/workspace-board-save-state-post-deploy-verification-done-entry-guard-port.ts` 会把受门禁、这次新进 Done、又没有已核验在途授权的卡改回原列，并告警。已核验在途授权指未过期的门禁在途授权，或未过期的 CLI 在途完成记录。普通待确认 token 不算：清单未全勾、原因还没给时也会发它。这里只能改回原列，不能整板拒绝，否则之后的每次整板保存都会失败。

**例外**：

- 删除任务不算进入 Done，不拦（仍记 `task_deleted`）；
- 会话中断一律保留原列，不发起进入 Done 的动作，也不触发结案门禁提示。

CLI 带原因的写法（`kanban task done` 与 `kanban deployment verification-complete / verification-confirm` 通用）：

```bash
kanban task done --task-id <id> --closure-reason-for-all-unchecked-items manual_reproduction_cost_exceeds_verification_value
kanban task done --task-id <id> --closure-reason-for-all-unchecked-items custom_reason_described_in_reason_text --closure-reason-text "…"
kanban task done --task-id <id> --closure-reasons-file reasons.json   # [{checklistItemId, uncheckedChecklistItemClosureReasonCode, uncheckedChecklistItemClosureReasonText?}]
```

`--force` 从来只跳过 token 握手，不跳过勾选。历史字段 `forcedCompletionWithoutAllVerificationsPassed` 名不副实，读取以 `confirmationTokenHandshakeSkippedByKanbanCliBreakGlassForceFlag` 为准，缺失时回退历史字段。旧 schema 把历史字段定为必填，所以 CLI 在途完成记录和补记请求在过渡期两个字段同值双写。只写新字段的记录一旦留在状态文件里，回滚到旧 binary 时整个文件会解析失败、被隔离。

## 面板在 All projects 视图下

### 从任务条目创建关联续接任务

每张任务的“核对清单”标题旁提供带文字的“创建关联续接任务”入口，活跃、已结案、Done 只读展示、历史及已从看板删除的保留条目均可发起。可选任意核对项，也可不选、仅携带任务和部署背景；选择不会改变核对结果。所选项被移除时需明确重置，避免把原本选定的断言静默改成仅携带背景。`＋` 仍仅在可修改清单时展开自定义项输入。

“下一步”打开现有建卡窗口，预填来源项目、Task、部署、所选断言的真实核对状态、指引及脚本结果，并暂存新任务指向原任务的 `reference_requirement_originates_from` 关系。关系的可选属性 `originatingPostDeployVerificationEntry` 保存精确来源（workspace、deployment、Task、一世身份与所选项 ID），不依赖 worktree 或原 Session。目标项目固定为来源项目，原 Task 的列、Session 与结案状态不会自动改变。标题与正文不预设存在故障，具体目标由开发者补充。已删除任务从保留的关系身份恢复来源，身份暂不可证明时反馈原因并允许重试，不伪造创建时间。

建卡沿用“先保存卡片、再保存关系、最后按需启动”链路。关系失败保留原卡身份和草稿，重试不重复建卡。草稿按项目隔离：刷新后从同一来源入口重开，选择保留恢复的草稿即可继续；不能用另一个项目的普通建卡入口恢复它。遇到已有草稿时必须先处理放弃确认，不静默合并或覆盖。

### 从 Task 定位自身或续接来源条目

主看板、Focus View（含固定卡头副本）及详情中的 `PDV` 按钮按需调用只读查询 `deployment.resolveTaskPostDeployVerificationEntryNavigationTargets`，不为每张卡增加轮询。只有一个保留目标时直接打开；自身与来源均有记录时提供选择。自身记录优先当前部署，否则取最近历史；续接来源始终指向创建时的精确部署，不能被后续部署同号 Task 的副本替代。

定位会打开浮动面板、展开目标部署分区和清单，并滚动、高亮、聚焦带 workspace/deployment/Task 完整身份的条目。跨项目来源只临时改变面板绑定，保留当前看板与焦点任务；关闭面板、使用顶栏普通入口或切换范围后恢复默认绑定。异步数据恢复后继续待完成定位，新请求与关闭操作会取消旧定位。

来源引用随关系持久保存，刷新后仍可定位；修改同一关系的文字时保留引用，改变端点或陈述方向时不沿用旧引用。旧草稿生成器的完整 `PDV workspace=… deployment=… task=…` 证据行及摘要首行，经关系对端身份校验后可兼容读取，不扫描任意 Prompt。来源记录已清理、项目不可用与关系读取失败分别反馈；关系读取失败不抹掉仍可确定的自身记录，损坏的 PDV 文件也不冒充“没有记录”。

### 面板的项目与卡片来源

顶栏按钮的待核对数与浮动面板共用 App 里唯一一份读模型（`usePostDeployVerification`），它绑定哪个 workspace 由范围决定（`web-ui/src/components/post-deploy-verification/post-deploy-verification-workspace-and-panel-task-card-board-source-for-board-or-single-project-scope.ts`）：

- **单项目范围**：绑定当前项目。没有部署记录的项目不显示按钮，与过去一致。
- **All projects**：面板不跟随当前项目，按钮与面板常驻。当前项目自己有部署组时仍绑定它，因为看板「移入 Done」的门禁预检只认当前项目的读模型；否则绑定最近部署过、已注册且可用的项目。候选列表来自无 scope 的只读 query `deployment.listWorkspacesHavingPostDeployVerificationDeploymentGroups`（纯读全局状态文件，不对账）。标题栏显示所绑定项目的名字。

折叠状态与单项目视图共用同一个持久偏好（`kanban.post-deploy-verification-collapsed`），默认展开。

面板条目的卡体与 controller 判列要读**所绑定项目**的 board，有两种来源：

| 来源 | 何时 | 卡体与「完成核对」 |
|---|---|---|
| `current_project_board_hydrated_in_browser` | 单项目范围；或 All projects 下所绑定项目 = 当前项目 = 浏览器里已水合 board 的项目 | 与主看板同一份 board、同一组卡片动作；移列走 `useBoardInteractions`，带 overlay |
| `runtime_board_snapshot_of_workspace_not_hydrated_in_browser` | 其余 All projects 情形，包括跨项目打开任务的过渡窗口（`currentProjectId` 已变、board 还是上一个项目的） | 向 runtime 读 `workspace.getState` 快照（30 秒轮询 + 该项目列计数变化去抖重读）；卡体只做展示，Done 按钮走条目自己的完成核对（历史组不可交互时改为在所属项目打开）；点卡，以及卡体按列画出的其余动作按钮（Start / Move to validation / Move to review / Restore），都在它所属的项目里打开该任务，不留点了没反应的按钮 |

taskId 只在项目内唯一，所以「读浏览器里的 board」的判据必须同时比对 `projectIdOwningHydratedBoard`，只比 `currentProjectId` 会在过渡窗口里把另一个项目的同号卡当成条目。

快照模式的移列（`web-ui/src/state/post-deploy-verification-panel-completion-move-into-done-for-workspace-board-not-hydrated-in-browser.ts`）先在服务端用 `taskCardAction.readTaskCardWithBoardColumn` 复检卡片所在列：快照最多旧 30 秒，而 token 按发放时的列算确认项，卡已漂移就不能用旧确认项推进 Done。复检通过后调用的仍是同一个 `taskCardAction.moveTaskCardIntoDone…` 门禁主路径。

自动脚本的持久 attempt、独立监督、退出证明与无浏览器恢复接线见 [脚本执行监督与恢复](post-deploy-verification-script-execution-attempt-supervision.md)。公共状态保持兼容，未确认退出仍显示 `running` 和“正在核验退出”。
