# AGENTS.md

本文件是仓库的 agent 上下文 canonical kernel——所有 harness 的单一真相源（Claude Code 经根 `CLAUDE.md` 的 `@AGENTS.md` 导入获得本文；不要把内容复制到第二份文件，双副本必漂移）。**仓库文档以中文为主要语言**（技术标识符、路径、命令保持英文原文）。

## 何时添加 / 不添加

添加（主动建议，别等被问）：用户不得不介入/纠正/手把手带过；多次往返才跑通；需读很多文件才理解的发现；改动牵涉意想不到的文件；行为与预期不符；用户明确要求。
不添加：读几个文件就能搞清楚的、显而易见的模式、标准实践。

归层规则：本文件只放**每会话都需要的承重规则 + 指针**，每条 1-3 行。post-mortem / 集成日志 / runbook 全文进 `docs/`（见文末指针表）；多步流程进 skill；必须恒成立的规则做成 hook/lint 而不是散文。维护方法论见 `docs/agent-context-management.md`。

---

## 部署后验证与工作流边界

- 任务实现完成后、宣告完成或进入 review 前跑简化 RVF，以本机 main 上的 `.codex/skills/cline-kanban-simplified-review-and-validated-fix/SKILL.md` 为准（任务工作树里的副本可能是旧版）。优先异构多席并行，至少交付两席；补位、修复复审与跳过条件按 skill 处理。
- 任务实现收尾 / 宣告完成 / 进入 review 前，必须调用 `cline-kanban-post-deploy-verification-authoring`，只注册真实实例才能验证的断言；行为变化时幂等 reconcile。
- 本地部署的持久阶段与复盘由独立 producer 配合通用 `task command-execution` 承接，不另建调度器；授权、候选绑定、幂等登记和独立发现合同见 `docs/local-deployment-execution-and-retrospective.md`。
- Kanban 仅提供通用任务、会话、等待与重启恢复；不编排 RVF 分界、自动 rewind、Land 再投递或阶段资格。人工 rewind、checkpoint、原生 fork 与前缀核验继续保留。
- 程序化侧会话恢复使用 `conversation-session resume`／`resumeTaskConversationSession`，保留持久 Stop；旧外部 `startTaskSession` 属于显式启动，会清除 Stop。身份与撤销事实见 `docs/task-collaboration-sessions.md` 的受限接续说明。
- **启动与续接分开**：`task start` 与浏览器「开始」只启动从没成功启动过的任务（共用 `isTaskCardMainSessionNeverSuccessfullyLaunched`），已有对话一律拒绝；续接主会话用 `task resume`（同界面 Restart）。新的启动入口不得以 Initial Prompt 覆盖既有对话：新进程的 hook 会覆盖原生身份（731ea，见 `docs/peer-kanban-instance-task-claim.md`「导入之后怎么续接」）。
- 旧 RVF 用 `kanban task rvf-history` 只读查询；历史完成、失败和投递事实独立展示，缺证及当前候选覆盖为 unknown。见 `docs/task-rvf-history-query.md`。
- 审阅、普通 Git 提交与 base 同步按本任务真实授权和各自约定执行。开工、计划与实现阶段不自动吸收 local main；Stop、禁止提交、同步、推送或部署的明确限制继续有效。
- 主动授权的 local deploy 默认覆盖范围内必要修复及本地部署分支提交；质量失败保留原件，经有界修复接续入口固定新候选后继续。提交／部署的本次明确禁令仍优先，合同见 `docs/local-redeployment-standard-entry-and-offline-recovery.md`。

---

## 仓库形态与命令

一个 git 仓里**三个互相独立的 npm 项目**（各有 package.json / tsconfig / vitest 配置）：运行时（根 `src/`）、Web UI（`web-ui/`）、Electron 壳（`packages/desktop/`）。根 vitest 排除 `packages/**` 与 `web-ui/**`——**在 `packages/` 下新增 workspace 时必须给 `.github/workflows/test.yml` 补 install/test 步骤**，否则悄悄掉出 CI。Node 支持下限就是 `engines >= 22`（CI 跑 ubuntu + macOS 的 Node 22）：涉及新 Node API 时以 22 为下限验证。

```bash
npm run dev:full         # 首选：运行时 watch + Vite 同开，自动挑空闲端口
npm run web:dev          # 仅 Vite（4173，/api 代理到 3484）——改 UI 用这个地址才有 HMR
npm run check:task       # 首选日常验证：biome + 增量 typecheck + 按需 web + 受影响测试（Tier 1）
npm run check:full       # 显式全量检查（biome + typecheck + 根全套测试；修复循环优先 check:full:incremental 断点补测；看板 Agent 默认拦截裸 check/test）
npm run train:run        # 单飞基线集中测试列车（推进 last_green_<platform>_sha 并签发可被 local-deploy 0s 复用的收据；失败归因见 train:triage 与 cline-kanban-mainline-test-monitor skill）
npm run web:typecheck    # web-ui 是独立 tsconfig，根 typecheck 覆盖不到——涉及前端/共享契约时必跑
npm run build && npm run dogfood -- --project <repo> --port auto   # 验证打包态（非源码态）行为
```

- `npm test` 是 `test:guarded`（`test:policy` AST 静态策略 + invoking-repository mutation canary + 宿主机资源并发闸门），**不要直接 `npx vitest`**——那会绕过策略、canary 与并发闸门。三个根 project：`precommit-safe`（`test/**/*.test.ts`）、`runtime-integration-parallel`（隔离集成测试并行）与 `runtime-integration-serial`（`test/runtime-integration-serial-files.ts` 清单，串行单 worker）；旧命令 `--project runtime-integration` 自动向下兼容展开。日常单卡与 RVF 前检优先 `npm run check:task` / `npm run test:affected`；看板任务 Agent 会话（`KANBAN_TASK_ID`）默认拦截无文件过滤的全量重型套件（确需全量改用 `npm run check:full` / `npm run test:full` / `npm run web:test:full` 或 `KANBAN_ALLOW_FULL_TEST_SUITE=1`，CI 与本地部署验证自动豁免），简化 RVF 审核席（`KANBAN_RVF_REVIEWER_SESSION=1`）硬禁止运行任何全量套件。策略与分档细则见 `test/mainline-test-train-policy.json` 与 `docs/mainline-test-train-and-resource-gated-testing.md`。web-ui 是另一套 vitest（jsdom、测试与源码同目录）：`npm run web:test`；e2e 用 Playwright：`npm --prefix web-ui run e2e`。桌面壳：`npm --prefix packages/desktop run typecheck|test`。
- Agent 优先用紧凑输出跑检查与测试。看板任务 Agent 会话默认启用，其他调用可设 `KANBAN_TEST_OUTPUT=compact`，排查通过用例日志时用 `KANBAN_TEST_OUTPUT=full`。见 [测试输出模式](test/README.md#测试输出模式)。
- **验证构建前先检查 `dist` 与 `web-ui/dist` 的 realpath**：任务 worktree 可能把它们软链到主仓库共享产物。必须先隔离两处输出，并显式设置 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY`；不能把更新共享产物当成普通验证构建。
- 安装依赖前同样检查 `node_modules`：`npm ci` 可能沿软链清空共享目标。先显式移除软链并确认目标路径，再在任务目录安装独立依赖。
- **主仓库的 `node_modules` 不随快进更新**，却同时服务运行实例与各任务软链。把改动 `package.json`／lockfile（根、`web-ui`、`packages/desktop` 各自）的提交带进本机 main 的一方，随即在主仓库跑增量 `npm install`（不用 `npm ci`），核对 lockfile 未被改写。同步 main 时发现共享依赖落后：有授权就去主仓库增量补装，否则只在任务目录独立安装并在汇报里说明。
- 真实 git 测试只能经 `test/git-repository-mutation-safety/isolated-git-test-workspace-fixture.ts` 操作仓库（细则见 `test/README.md`）。
- tmux 测试只经 `test/utilities/isolated-test-owned-tmux-server.ts` 绑定自有 socket，校验归属后按 session 清理；禁止 `kill-server`。仅改 `TMUX_TMPDIR` 不能覆盖继承的 `TMUX`，派生环境也须清除 `TMUX/TMUX_PANE`。见 `test/README.md`。
- runtime 测试的 `createSpawnedChildProcessRegistrySigkilledAfterEachTest` 只登记句柄，必须显式在 `afterEach` 调用其回收方法；不能让仍在写盘的 runtime 与 fixture 清理并发。
- 计时 / 资源阈值断言（等子进程退出、性能绊线、RSS 上限）按 `test/README.md`「负载敏感的墙钟 / 资源断言」分类：测试侧等待用两档（软档只告警、硬档才失败），并闭合用例与 hook 超时；**不要**用宿主 CPU 争用信号放过失败（实测不可靠）。
- pre-commit（husky）为纯静态门禁，不再运行 Vitest：始终执行 `biome check --staged`；暂存区涉及 `test/` 下 TS 文件时跑 `npm run test:policy`，涉及根项目代码/测试/TypeScript 或依赖配置时跑 `npm run typecheck`。

## 架构 orientation（读单个文件看不出来的部分）

- **三层职责**：浏览器是控制面；本地运行时是长驻唯一真相源；执行层才是 agent 本体。session/board 摘要状态**不靠浏览器轮询**——`src/server/runtime-state-hub.ts` 批量广播 → `use-runtime-state-stream.ts` → `App.tsx`，加 summary 字段只改契约即可搭车。但 **workspace diff 仍是定时轮询**，别假设它在推流链路上。
- **外部工作流只保存引用与观察快照**：`task external-workflow bind/get` 绑定 workspace/task/incarnation 与原 Run；业务阶段、Stop 和当前资格仍由所属 Plugin 判断，不用卡片投影授权执行。见 `docs/task-external-workflow-run-references.md`。
- **两种可执行 session transport** 由 `src/core/agent-catalog.ts` 声明：`pty_terminal` → `src/terminal/`；`acp_stdio_subprocess`（omp 可切换，默认仍为 PTY）→ `src/acp-client-session/`。共享聊天面板与 hooks 使用 `agent-conversation-*` 命名，判断活会话时必须读取 summary 的实际通道。
- **Cline agent 已彻底退役**：SDK、CLI adapter、专属账号/provider/MCP/telemetry/反馈界面已删除；`cline` 身份、旧 transport 和存储字段只为读取历史保留，所有执行入口必须明确拒绝。恢复依据与重新接入边界见 `docs/cline-agent-retirement.md`；不得把历史字段当成仍可启动的能力。
- **Factory Droid 与 Kiro 保留接入、停止后续适配**：`droid` / `kiro` 的现有实现、启动入口、历史数据及回归测试保留；不再跟进其 CLI / 协议变化、补齐专属能力，也不作为新功能的适配或验收要求。共享能力改动可自然覆盖；只有用户明确要求时再恢复针对性适配。
- **契约双点**：zod schema 主来源在 `src/core/api-contract.ts`；procedure 层契约（有哪些 procedure、input/output 绑定、就地派生的输入 schema）在 `src/trpc/app-router.ts`——新增/改 procedure 两处都要看。web-ui 直接 import 运行时源码：纯类型引用加 `web-ui/tsconfig.json` 即可；**有值引用必须三处同步**（tsconfig + vite.config + vitest.config），漏一处就是「类型过了但运行/测试解析失败」。
- **续跑既有对话只用 `priorAgentConversationResumption` 表达**：字段在场即续跑机制（不重投 prompt、不重放 Plan 起步、开局 review）；`resumptionCause` 只经 `src/core/prior-agent-conversation-resumption.ts` 策略表决定恢复附带效果（守卫、清聊天、取模型）。新增续跑入口选成因，不另加布尔；旧 `resumeFromTrash`（trash 列即 Done）只在契约边界归一化。
- **Queue 是任务消息的统一投递观察面**：新增 Kanban 主动消息先经 `managed-task-prompt-delivery-coordinator.ts` 登记；只有 `after_agent_turn` 进入等待调度。类型/来源显示元数据不能写入控制后台让位的 `source`，也不能把受理冒充送达。语义见 `.plan/docs/queued-task-prompt-delivery-semantics.md` §12。
- **所属后台结果独立接续**：核验执行归属后，其他所属等待不拦当前结果；PTY 与 ACP 的接受路径都只能解除本执行的等待。恢复指纹排除自身 park 的时间戳与标签，不能因此补发预算。见 `docs/task-owned-command-execution-and-result-delivery.md`。
- **前端**：`web-ui/src/App.tsx` 是组合根（别让它长成第二个运行时编排器）；「这个行为怎么实现的」先查 `web-ui/src/hooks/`，别从组件翻起。
- **任务概况与进展分开**：独立 `taskDescription` 不覆盖 Initial Prompt；实施开始核对名称与简介，更新概况带读取时版本。Progress 增量记录阶段结果，查卡只取当前主会话投影；旧阶段目标不能推断成功。见 `docs/task-description-and-work-progress.md`。
- **独立填写窗由页面级宿主持有**：入口只登记窗口，导航不卸载表单；任务键带 workspace/task/incarnation，保存绑定打开时归属。任务编辑器入口不得与窗口 controller 竞争持久草稿。见 `docs/non-modal-floating-form-windows-and-retained-sessions.md`。
- **lint 强制的边界**（biome + `grit/*.grit`，各条 includes 作用域外仍只是约定）：禁止重新引入已退役的 `@clinebot/*` 依赖；`createWorkspaceTrpcClient` 仅限 `web-ui/src/runtime/*-query.ts`；`src/`（除 `cli.ts`）禁 `console.*` 与 `process.exit`；禁解构 `process.env`；`src/commands/**` 禁直写 board/sessions（`mutateWorkspaceState` 等）、禁 import 关系账本模块、禁写 PDV `verifiedAt`——CLI 写动词一律走 runtime procedure，否则关系账本记不到行动者（dd2db 1a）。格式：tab 缩进、indentWidth 3、lineWidth 120。

## 铁律（每条都踩出过事故；细节见指针，此处只放承重规则）

- **任务命令和普通启动不得隐式登记项目**：仅解析已有归属；Agent 显式新增须有路径预览、用户授权原话及来源。重复项目先保全迁移任务与会话，再注销索引，禁止用永久删除代替合并。见 `docs/duplicate-project-registration-and-task-preserving-consolidation.md`。

- **独立 PTY host 的偏好与实际归属分开**：关闭新托管仍须接回存量；只读诊断不能抢 controller，Codex 控制宿主不等于 PTY 独立保活。部署前逐会话核验，非托管活会话默认等自然结束。见 `docs/agent-session-pty-host-persistent-enablement-and-deployment-continuity.md`。
- **Codex 原生配置和会话存储分开**：看板桥接用户原生配置，保持历史与 SQLite 隔离。旧 writer 只作兼容与证据保全，禁止按目录年龄清除。见 [profiles 退役](docs/codex-profile-retirement-and-storage-preservation.md)。
- **facet 模型**：`turnOwner` / `liveness` / `userTurnKind` 三 facet 是写时主真相，legacy `state` 是纯派生投影。① 绝不手写 `state:` 进 summary patch（一切写入走终端与 ACP 的 `updateSummary` 漏斗）；② 每次 facet 写入必须是完整三元组（残缺的会在广播/持久化边界的 Zod superRefine 炸开）；③ 消费者经 `resolveSessionFacets` 读 facet，决策**绝不**读 `summary.state`。全文：`docs/session-facet-model.md`。
- **模态待答判据**集中在 `session-activity.ts` 的 `MODAL_USER_DECISION_TURN_KINDS`：有意只收 question / plan_review / permission / needs_input，**绝不含 `review`**——review 是程序化投递的目标态，算进去 = 每次投递让位、永不落地。
- **卡片历史时间与进程待命时间分开**：每条会话独立维护 `lastEffectiveAgentConversationActivityObservation` 与 `lastAgentConversationUserHandoffObservation`；恢复进程不刷新历史交棒。卡片默认仅常驻创建时间（`card.createdAt`）与跨会话综合推进时间，交棒时间保留底层消费者并在卡片 Tooltip 与 Sessions 面板展示；`currentAgentProcessUserTurnIdleRetentionStarted` 只驱动本代回收，旧四字段仅兼容读。全文：`docs/agent-output-timestamps.md`。
- **有效活动必须有会话归属与语义证据**：前置提交 hook、Enter、PTY 重绘不证明接受；原生用户记录或可关联协议处理事件确认后才推进接受边沿。各独立会话各记活动不互写，任务级推进时间药丸、Viewing System 排序/时间窗、CLI 与 Spotlight 综合归属该卡的全部会话（`main` / `task_collaborator` / `by_the_way` / `former_main`）；Cache warm、Running 与自动流转仍按主会话独立判定，Cursor 新内容仅作显式估计。全文同上。
- **Claude 的用户正文必须先还原粘贴包装**：≥2.1.330 的 bracketed paste 在转录与 UserPromptSubmit hook 里都包成 `pasted_content`，读取一律经 `claude-code-pasted-content-wrapper-unwrapping.ts`，且两侧同口径（id 是会话级的，不当身份）；Esc 中断不发任何 hook，只有转录中断标记可交还回合。见 `docs/post-mortems/claude-code-pasted-content-wrapper-and-interrupt-delivery-2026-11-28.md`。
- **输入接受不能受工具历史预算阻塞**：Codex 用户消息单独记原生位置水位；历史补证只修正标记，不发布新输入或重开回合。持久扫描、按键候选和退出/Rewind 边界见 `docs/runbooks/prompt-submission-acceptance-reconciliation.md`。
- **Codex 暂存与注入分开**：Ctrl+S／Cmd+S 只走本代原生编辑器桥接，写库失败须非零退出；确认原生清框/恢复后才解锁与回放。注入继续 `turn/start`，旧会话不得转发无效 Ctrl+S。协议与恢复见 `docs/codex-draft-stash-to-prompts.md`。
- **独立原生回合二次查询恢复只允许确证尚未写入的条目**：`runtime-server` 组合 validator 时须透传写入阶段；提交可能开始标记先持久化，再写正文。阶段丢失会产生“消息已发送、重启仍认为未写入”的危险状态，接线与验收见 `docs/runbooks/native-independent-user-turn-before-submission-query-recovery.md`。
- **Post-Deploy Verification 的结案判据只在服务端**（`src/deployment/post-deploy-verification-done-entry-gate.ts`）：所有进 Done 的入口都走 `taskCardAction.moveTaskCardIntoDone…` 的门禁（整板 saveState 另有兜底改回原列），受门禁的卡未勾项必须逐项带原因；带原因结案**不是**「PDV 通过」（不写 `verifiedAt`，账本另记事件）。判据键必须带 workspaceId。全文：`docs/post-deploy-verification.md`。
- **工作区 JSON 是已提交快照的投影**：读取和缓存必须识别快照日志与 `workspaceStateSnapshotCommitId`；后续写入先恢复投影再比较 revision，不重做业务变更。新旧写锁协议切换须核验旧写入者退出，回退先投影日志；见 `docs/filesystem-kernel-write-locks-and-workspace-state-snapshot-commits.md`。
- **普通主会话完成事件的持久受理不等于应用**：投递回执与 facet 同一次权威快照提交；恢复保留原代、原回合与原捕获时间，不重开 agent 或付费维护。通知对账不冒充送达，见 `docs/high-load-workspace-read-and-hook-lifecycle-event-recovery.md`。
- **plan 起步与权限档位是两条正交轴**：`startInPlanMode` 不得翻译成降权；harness 表达不了中间档时**只收紧不放宽**（回落「每次询问」，绝不回落全放行）。rationale：`docs/adr/0002-plan-mode-permission-mode-orthogonal.md`。
- **Viewing System：范围只做过滤、分组只做分区、时间窗只作用于取景**：首页与 Focus View 左栏只有一套视图，唯一数据源是跨项目条目；分组纯函数在 core（`viewing-system-task-section-grouping.ts`，CLI 共用），分区怎么画只按分区 ID 查表。**禁止按「范围 × 分组」组合分支**，行上信息按条目事实判定。见 `docs/viewing-system-scope-grouping-and-activity-window.md`。
- **Shelved 独立于 Stage**：`taskShelvingState` 由服务端卡片动作维护；Shelved 是视图里的独立分区，持久看板仍只有五个真实 Stage。搁置卡禁止自动移列，解除后不重放旧活动；边界与验收见 `docs/task-shelving-state-and-display-groups.md`。
- **卡片动作有两条 handler 链**（当前项目：App 单点组装的 `currentProjectTaskCardsForRowExpansion` / Focus View 焦点卡；其他项目：`use-task-card-action-handlers-for-other-project-cards-…`），门控统一走 `buildTaskCardBusinessProps`：新增/改 per-card action 必须两条链同步，否则按钮渲染了却什么都不做（旧 BoardCard 双宿主时代已发 bug）。卡片上的关系**徽标与横幅**同此规则。细节：`docs/architecture.md` 的 Task card handler chains 小节。
- **Done 卡复用完整工作台但禁止执行**：会话中断保留原列，浏览器与项目计数都不得将其推断为结案；历史 query 不启动 agent 或创建工作树；Findings 与 Prompts 的会话归属不能依赖实时聊天投影或仅按卡片 ID 判断。执行入口及历史来源见 `docs/done-task-read-only-workbench.md`。
- **工作单元间关系账本只追加、不可撤销**（dd2db，`src/inter-work-unit-relation-ledger/`，库在 `~/.cline/kanban/inter-work-unit-relation-ledger/`）：验证关系相关的 UI / CLI 须同时隔离 HOME 与 `KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT`（后者优先于 HOME；`dev:full` 默认已隔离账本），绝不对真实 HOME 的 runtime 造数据——写进去的事件删不掉，只能追加补偿。记录型关系是读时从事件推出的投影，改投影规则要升 `RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION`。
- **对其他实例开放的 procedure 默认拒绝**：来访实例只能调用 `src/core/peer-kanban-instance-ingress-procedure-classification.ts` 登记的 procedure，每个 procedure 必须从路由器的共同基座构造（穷尽性测试会拦）。限定项目 ID（`<实例>~<workspaceId>`）绝不进本机 scope 解析或路径拼接；来访方的页面 nonce 与 CLI 声明头不在所属实例解析。见 `docs/peer-kanban-instance-access-and-unified-board.md`。
- **跨实例认领：任一时刻至多一张卡有执行资格**。A 从受理起围栏、B 在观察到 released 之前围栏；released 只在 B 的回读证据与 A 的停写证据（工作树与附属存储冻结后未变）都成立时写。B 把找不到、不可达、401 一律当「结果未知」，commit 之后不删本机物化；新的执行或改工作树入口必须经同一执行围栏（`src/core/task-peer-instance-ownership-transfer-execution-gate.ts`）。协议新字段只在对方预检声明支持后才发（请求 schema 是 strict 的）。见 `docs/peer-kanban-instance-task-claim.md`。
- **查卡恢复必须按执行归属判断**：其他实例启动不等于本轮查询经历重启；只收口归属已退出的轮次，心跳不可读时保留未知态。持久图片与文本协议适配见 `docs/architecture/task-lookup-query-execution-ownership-and-persistent-prompt-images.md`。
- **手机 Focus View 的三处展开必须独立**：上方导航与工具、Task Card 详情、下方按键栏只共享单一闲置收起通知，手动展开互不联动；滚轮按钮经 xterm 滚轮入口驱动当前会话，阅读模式滚当前文档。所有权、Chrome 合成事件兼容与验证见 `docs/mobile-focus-view-collapsible-controls-and-mouse-wheel-scrolling.md`。
- **后台启动终端的估算尺寸须匹配响应式布局**：手机终端使用整页宽度，不能扣掉桌面并排 diff 的宽度；否则 Codex 可能以 1–3 列启动，首条提示词一直等到打开详情后才投递。证据与验收见 `docs/post-mortems/codex-mobile-background-startup-terminal-width-2026-10-19.md`。
- **Focus View 的分区卡头也有两份渲染**：行内卡头 + `FocusViewGroupHeaderRails` 钉住的孪生卡头（不透明 overlay，钉住时盖住行内卡头）。卡头上的状态与交互必须两边都接（旧 `StageHeaderRails` 的孪生卡头曾写死「已展开」、折不动，两次被报）；跳到某分区不能用 `scrollIntoView({block:"start"})`（落点正在 rail 之下），rail 条目几何与滚动落点的单一真源是 `stage-header-rail-geometry.ts`。
- **隐式续跑的 cwd-latest 必须保持任务目录范围**：Codex `resume/fork --last` 的隔离配置放在子命令后；显式 ID 的跨目录复用保留。不能用「切换执行 cwd」代替「重新选会话」。原生回归、OMP 例外与后备方案见 `docs/runbooks/agent-conversation-resume-working-directory-isolation.md`。
- **Claude `/background`，或在空输入框按 ←（agent view 手势，改不了键但可在 `/config` 关掉「← opens agents」，kanban 里多为误触），会把对话搬进 Claude 自己的守护进程**，之后按 id 续跑会被拒绝并秒退。续跑前预检 `claude-code-background-session-ownership-preflight-before-resume.ts` 负责处理：后台会话 idle 且输入框为空时才自动收回，否则拒绝，并盯梢等待或交给终端面板一键接管。注意 Claude 报的 `idle` 不排除外部编辑器 / 未提交草稿；`claude agents --json` 还会列出退役后台任务的残留（无 `pid`），不算占用。守护进程的 env 继承自第一个拉起它的进程（已实测），所以 `/bg` 出去的会话，hook 可能报到别的任务上（未修）。全文：`docs/post-mortems/claude-code-background-session-resume-refusal-2026-10-07.md`。
- **诊断与告警要留得住、但不参与决策**：运行时 stderr 由镜像带时间戳落盘，journal 按日分段只追加；任务告警档案（`src/task-incident-event-archive/`）只用于观察取证，任何运行时决策不得读它。吞错与 fail-open 降级须计数留痕或另存原文；留存旁路文件不得放进 workspace 目录（重复项目合并会拒绝不认识的文件）；测试须隔离档案、镜像与另存根目录。见 `docs/durable-retention-of-diagnostics-and-task-incidents.md`。
- **生产状态域与工作树写入卫生**：临时实验、排查转储与测试残骸不得直接写进 `~/.cline/kanban/` 根或 `workspaces/<id>/`（部署保全会将其视为正式运行状态）；任务工作树内的本地临时产物须放进 `.gitignore` 覆盖路径或 scratch 目录。
- **终端 agent 检测/启动别走交互 shell**（`zsh -i`、shell fallback 命令发现等）：重 shell init（conda/nvm）下每任务一次会冻结运行时。显式 shell 终端例外。
- **headless 远端**（SSH+tunnel）没有 zenity/kdialog：folder picker 用手动路径兜底，别引桌面包。
- Node 22 CI 挂起：先查活体子进程 / SDK-host 启动路径，别先假设测试慢。调查史：`.plan/docs/node22-ci-hanging-tests-investigation.md`。
- **订阅配额控制面严禁向 Working Agent 暴露（Quota-Blind，f5026）**：配额状态与能力令牌仅存于 `~/.cline/kanban-quota-control-plane/`（0700/0600），绝不写 `process.env`、通用诊断日志或任务摘要；`subscriptionQuota.*` 强校验 Web UI nonce 或独立能力令牌，`src/prompts/**`、`src/terminal/`、`src/acp-client-session/**` 与 `src/commands/task.ts|diagnostics.ts` 由 Biome 静态禁引 `src/subscription-quota/**`，且系统绝不自动消耗 `ResetCredit`。见 `docs/subscription-quota-observability-and-quota-blind-isolation.md`。
- **Exploratory Mode：findings 已落地（M2）；session map 已退役，会话结构改由独立包 `agent-conversation-exploration-thread-graph`（`~/Documents/GitHub/` 同名仓库，经 `github:` 依赖引入）建模，本仓库只做宿主胶水**：turn 编号权威在 `src/conversation-tree/conversation-turn-projection.ts`（web-ui 复用其同源边界分类器，两侧不得各自改写；PTY 会话的 turn 序列来源是核心包的 transcript 投影，两者不混）；findings 唯一写点是 `src/trpc/exploratory-api.ts` 的六个 procedure（UI 保存/确认/拒绝/归档 + agent 的 `ingest-finding-candidate`）加 runtime 内部的跨实例认领导入 `importFindingsFromPeerInstanceClaim`（第七个，不对外开 procedure），全落 `src/state/exploratory-findings-store.ts` 的 mutate 原语；pending 建议确认前不是资产，reject = 物理删除）；终端 agent 原生会话身份只认 hook stdin 的 `session_id` 或 kanban 在 spawn 前分配并落盘的 id（Cursor：`--resume <新 UUID>` 开局；能力见 catalog `nativeConversationSessionIdentityCaptureMethod`）（summary sidecar `agentNativeConversationSessionIdentity`，绝不从路径反推；唯一例外是 Cursor 存量的「桶内唯一对话」回填，见 `docs/agent-harness-cursor.md` §6）；fork 作业要逐字复用的启动参数（model 字面值 / append-system-prompt 全文 / settings 路径）在**启动那一刻**快照进 summary sidecar `agentSessionForkReplayLaunchArguments`，**绝不在触发时重算**——重算拿到的是当前代码算出来的值，不是这个会话实际在跑的值（「逐字一致才命中 prompt cache」那条原立论已被实测证伪；普通持久化 fork 首轮仍可能失效，官方临时 root fork 已另测成功，路径差异见 `docs/agent-session-fork-prompt-cache-measurements.md` 第九节与 `docs/agent-session-fork-prompt-cache-investigation-final-report.md`）；维护作业的触发闸在 `src/exploration-thread-graph/`（模式 / 防抖 / 单飞 / 节流四道，**每一道都是成本闸**——不能假定普通持久化 fork 首轮会复用父缓存，重型会话曾单次 ≈ $4.5（446k opus 历史实测；跨 harness 对照与当前路径差异见 `docs/agent-session-fork-prompt-cache-measurements.md`，**须按 agent、fork 路径、配置与规模判断，轻量样本不能证明生产重型会话已修复**）；账本按 **workspace+exploration 联合计账**，只用 taskId 会因跨 project 撞号而**少跑**；Stop 边沿的 turn 源必须 `treatFinalTurnAsCompleted: true`，否则每次少判一个 turn）；作业分身 env `AGENT_CONVERSATION_EXPLORATION_WORK_BRANCH_JOB=1` 时 `kanban hooks` 整体短路 + PreToolUse deny；**不要为 thread graph 在本仓库重建 store / 漏斗 / 作业**。改 findings / 投影 / 胶水前先读 `docs/exploratory-mode-host-integration.md`。

## 约定

TypeScript：
- No any unless absolutely necessary；外部 API 类型查 node_modules 而非猜；优先用 SDK 提供的类型/schema/helper，别本地重定义。
- NEVER inline imports（无 `await import("./foo.js")`、无类型位 `import("pkg").Type`、无动态 import 类型）。
- NEVER 为过时的依赖删改/降级代码来消类型错误——升级依赖。

Git / GitHub：
- NEVER commit unless user asks。
- 读 issue 必读全部 comments：`gh issue view <number> --json title,body,comments,labels,state`；关 issue 在 commit message 里写 `fixes #<number>` / `closes #<number>`。

架构意见：
- 避免只转发 props / 搬移 JSX 的薄壳封装；优先抽领域逻辑（state、effects、async 编排）。
- 凡标识符的含义由外部系统在运行时解析且随上游漂移（`latest` 别名、浮动 ref），**不得把当前解析结果固化进标签/常量/文案**——要么呈现别名本身，要么钉死具体版本。
- 加自定义工具代码前，先评估维护良好的第三方包能否替代。

web-ui：
- 栈：Tailwind CSS v4 + Radix UI + lucide-react。**不要 Blueprint**，不要 `dark:` 前缀（主题恒暗）。本地 hook 优先 `react-use`（`@/utils/react-use`）。
- 样式以 Tailwind utility + `cn()` 为主，inline style 只给真动态值。设计 tokens 以 `web-ui/src/styles/globals.css` 的 `@theme` 为准（勿在文档里抄十六进制快照）。
- UI primitives 在 `web-ui/src/components/ui/`（button/dialog/tooltip/kbd/spinner/cn 等），用前先查目录现状；toast 用 `sonner` 或 `showAppToast`。

## 参考文档

| 文档 | 内容 |
| --- | --- |
| `installation.md` | 安装单一出处（前置要求 / 三项目依赖 / 全局 link / 卸载） |
| `docs/architecture.md` | 系统图、运行时模式、所有权表、卡片动作 handler 链小节 |
| `docs/viewing-system-scope-grouping-and-activity-window.md` | 统一任务视图：项目范围 × 分组模式、时间窗与排序、项目 / 设备筛选、顺序锁、多选发起、已退役的看板与 PDV 旧锚点承接 |
| `docs/task-assistance-api-provider-routing.md` | 辅助 AI API 主备路由、持久冷却、图片兼容及轻量项目归属 Context |
| `docs/task-editor-floating-window-and-project-assignment.md` | 创建与 Backlog 共用浮窗、设置显示偏好、项目迁移恢复及单轮 AI 分析 |
| `docs/non-modal-floating-form-windows-and-retained-sessions.md` | 通用填写浮窗、常驻宿主、实例归属、焦点层级及跨页面保存 |
| `docs/visited-task-navigation-history.md` | 跨项目访问历史、前后导航、浏览器持久快照与 Backlog 浮窗实际显示回报 |
| `docs/task-editor-creation-submission-recovery.md` | 新建提交的冻结身份、保存即关闭、后续步骤恢复与启动前持久边界 |
| `src/codex-native-session-control-host/` | 每代 Codex TUI 的独享控制宿主；端点随 summary/adoption record 接管，退出资源由 PTY 内监督进程持有 |
| `docs/task-collaboration-sessions.md` | Sessions 角色、跨 agent 协作会话、独立启动快照与恢复边界 |
| `docs/peer-kanban-instance-access-and-unified-board.md` | 跨实例统一看板：配对与三档权限、对端入口、转发与 ID 改写、跨实例消息与建卡的幂等、来访记录、首版边界 |
| `docs/peer-kanban-instance-task-claim.md` | 跨实例认领：执行围栏与写入漏斗、迁出/认领状态机与不变式、租约与撤权、Git 与会话材料、附属存储、复制之后的对账、只迁卡片、批量与共享 bundle、界面、CLI、未落地边界 |
| `docs/task-creation-origin-metadata.md` | 任务创始来源：创建者类别、所在实例、派生来源与来源会话的读时推导，另一实例上的工作单元引用，跨设备建卡的双向来源与认领导入 |
| `docs/codex-session-restart-additional-startup-arguments.md` | Codex 单次重启参数、覆盖规则、原生旁路与实际 argv/身份/目录证据 |
| `docs/task-initial-prompt-structured-markup.md` | 可解析的 Markdown 执行正文、自动创建记录、按需查证和历史兼容边界 |
| `DEVELOPMENT.md` | dev/dogfood 工作流、tmux 长驻约定、hook 事件→状态迁移映射 |
| `test/README.md` | 测试执行形态、宿主并发闸门、并行拆档与 git 安全契约 |
| `docs/mainline-test-train-and-resource-gated-testing.md` | 多任务测试资源并发闸门、Tier 1 `check:task`、并行拆档及 Phase 2 基线集中测试列车与 Monitor AI 契约 |
| `docs/cli-environment.md` | CLI/hook 环境变量 |
| `docs/remote-access-via-tailscale-serve.md` | 经 Tailscale Serve HTTPS 暴露远程访问、受信 Origin、跨重启/重部署保持、代理分流与 Remote-SSH 深链 |
| `docs/durable-retention-of-diagnostics-and-task-incidents.md` | 状态、告警与报错的长期留存：stderr 镜像、journal 日分段与三档策略、外部日志轮转、任务告警档案、retention 报告与后续项 |
| `docs/task-list-git-query-scope-caching-and-resource-verification.md` | 列表 Git 查询范围、身份与归属失效、失败恢复及资源对照 |
| `docs/codex-conversation-storage-isolation.md` | Codex 独立存储、旧目录绑定、整族停写门禁、历史迁移与回退及 App Recents 待验边界 |
| `docs/codex-configuration-writers-and-sync.md` | Codex 持久配置 writer、历史桥接、增量合并、选择性同步、原所有者重载及阶段闭包 |
| `docs/codex-source-shared-plugin-installation-and-native-update-coordination.md` | Codex 同源 plugins／marketplace 双根、原生安装单写者、跨 profile 中断恢复及能力边界 |
| `docs/agent-context-management.md` | 上下文管理方法论（本文件的维护规则由此而来） |
| `docs/session-facet-model.md` / `docs/agent-output-timestamps.md` | facet 模型与双时间戳机制全文 |
| `docs/subscription-quota-observability-and-quota-blind-isolation.md` | 订阅配额速率预测、1.5–2× 抗噪滞回门槛、多设备单主去重、Webhook 推送与五层 Quota-Blind 硬隔离 |
| `docs/exploratory-mode-host-integration.md` | Exploratory Mode 集成要点（投影层 / 指令注入 / N0a 身份 sidecar / 作业 hook 短路 / findings 链路 / 与核心包的契约指针） |
| `docs/post-deploy-verification.md` / `docs/post-deploy-verification-natural-usage-observation-pipeline-design.md` | PDV 现行机制（三区归属、门禁、原因码、待观察记录）与「自然使用中多模态判定」pipeline 设计稿 |
| `docs/post-deploy-verification-script-execution-attempt-supervision.md` | 自动脚本的持久 attempt、原生进程监督、退出确认与无浏览器恢复边界 |
| `docs/agent-session-fork-prompt-cache-measurements.md` | 五家 harness 的 fork prompt cache 实测（谁能命中、遥测陷阱、复现成本） |
| `docs/post-mortems/codex-memory-consolidation-hook-overwrites-resume-identity-2026-10-20.md` | Codex 后台记忆整理 hook 的整事件隔离、原生转录续接预检与坏身份现场恢复 |
| `docs/terminal-io.md` | output-reactions、终端 visibility 协议、PTY/argv 特殊字符安全 |
| `docs/task-conversation-transcript-document-reader.md` | Agent 文档阅读的持久转录来源、稳定快照、分页与阅读状态保留；普通 shell 的终端缓冲区边界 |
| `docs/automatic-agent-failure-continuation.md` | 网络／容量自动恢复、独立开关、持久 episode、原生投递与重启核对 |
| `docs/prompt-library-agent-input-focus-handoff.md` | Prompt / Command 显式填入的同步聚焦、手机页签交接与来源条目点击稳定性 |
| `docs/agent-harness-kimi.md` / `docs/agent-harness-omp-acp.md` / `docs/agent-harness-cursor.md` | Kimi、oh-my-pi(ACP) 与 Cursor 接入坑（Cursor：chat store 布局、trust、启动前分配 id、续跑预检） |
| `docs/post-mortems/native-session-identity-rewind-resume-2026-09-24.md` | Rewind 原生 ID 追踪、Codex 配置层丢 hook、Kimi/OMP 恢复与跨重启验证 |
| `docs/post-mortems/codex-request-user-input-recovery-and-history-2026-10-17.md` | Codex 原生问答 envelope、分页恢复链、真实答案与 aborted 区分、恢复答题与历史去重 |
| `docs/runbooks/` | 跨层改动 runbook（summary 字段/设置开关、agent CLI 能力探测） |
| `docs/adr/` / `docs/post-mortems/` | 决策记录与事故复盘 |
| `.plan/docs/` | 活跃计划与大型重构历史（非上手必读） |
