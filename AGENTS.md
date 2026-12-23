# AGENTS.md

本文件是仓库 agent 上下文 canonical kernel——所有 harness 的单一真相源（Claude Code 经根 `CLAUDE.md` 的 `@AGENTS.md` 导入，禁建第二份副本）。**仓库文档以中文为主**（技术标识符、路径、命令保持英文原文）。

## 何时添加 / 不添加

添加（主动建议）：用户介入纠正；多次往返才跑通；需读多文件才理解的发现；改动牵涉意想不到的文件；行为与预期不符；用户明确要求。不添加：显而易见的模式或标准实践。
归层规则：本文件只放**每会话都需要的承重规则 + 指针**（每条 1–3 行），受字节预算单测约束（`<= 22 KB`，防 harness 静默截断）。详文进 `docs/`，多步流程进 skill，恒成立规则做成 hook/lint。方法论见 `docs/agent-context-management.md`。

---

## 部署后验证与工作流边界

- 实现完成后、宣告完成或进 review 前跑简化 RVF，以**本机 main** 上的 `.codex/skills/cline-kanban-simplified-review-and-validated-fix/SKILL.md` 为准（worktree 副本可能旧）。优先异构并行 ≥2 席，补位/复审/跳过按 skill 执行。
- 实现收尾 / review 前必调 `cline-kanban-post-deploy-verification-authoring`，只注册真实实例才能验证的断言；行为变化时幂等 reconcile。
- 本地部署由独立 producer 配合通用 `task command-execution` 承接，不另建调度器 → `docs/local-deployment-execution-and-retrospective.md`。
- Kanban 仅提供通用任务、会话、等待与重启恢复，不编排 RVF/自动 rewind/Land/阶段资格；保留人工 rewind、checkpoint、原生 fork 与前缀核验。
- 侧会话恢复用 `conversation-session resume`／`resumeTaskConversationSession`（保留 Stop）；旧 `startTaskSession` 为显式启动（清 Stop）→ `docs/task-collaboration-sessions.md`。
- **启动与续接分开**：`task start` / 浏览器「开始」只启从未成功启动过的任务（`isTaskCardMainSessionNeverSuccessfullyLaunched`），已有对话一律拒绝；续接主会话用 `task resume`（界面 Restart），不得以 Initial Prompt 覆盖既有对话（hook 会覆盖原生身份）→ `docs/peer-kanban-instance-task-claim.md`。
- 旧 RVF 用 `kanban task rvf-history` 只读查询；缺证与当前候选覆盖标 `unknown` → `docs/task-rvf-history-query.md`。
- **跨设备同步**：Remote-first 以 origin/main 为准，绿水位/deploy-ready/认领/部署影响 notes/WIP 在私有伴生仓（推送前 fail-closed 核验私有，禁推公开）；目标仓 git config `kanban.crossDeviceSync.*`，自动部署须用户登记原话 → `docs/cross-device-git-sync.md`。
- base 同步与部署按真实授权执行。开工/计划/实现阶段不自动吸收 local main。Stop 及禁止提交/同步/推送/部署的明确限制优先。主动授权的 local deploy 边界见 `docs/local-redeployment-standard-entry-and-offline-recovery.md`。
- **编排卡长期授权**：合入本机 main、本机部署若使用本仓 git config `kanban.standingAuthorization.*` 的登记，须逐项核对。匹配的动作不再逐次询问，对不上就停下问。agent 不得自行新增或扩大登记 → `docs/orchestrated-task-standing-authorization.md`。

---

## 仓库形态与命令

单仓内**三个独立 npm 项目**（各自 `package.json`/tsconfig/vitest）：运行时（根 `src/`）、Web UI（`web-ui/`）、Electron 壳（`packages/desktop/`）。根 vitest 排除 `packages/**` 与 `web-ui/**`——**`packages/` 下新增 workspace 须同步补 `.github/workflows/test.yml`**。Node 下限 `engines >= 22`（CI 当前仅跑 macOS Node 22；Linux 与 Windows 适配及对应 CI 管线暂缓冻结）。

```bash
npm run dev:full         # 首选：运行时 watch + Vite 同开，自动挑空闲端口
npm run web:dev          # 仅 Vite（4173，/api 代理到 3484）——改 UI 才有 HMR
npm run check:task       # 首选日常验证：biome + 增量 typecheck + 按需 web + 受影响测试（Tier 1）
npm run check:full       # 显式全量检查（修复循环优先 check:full:incremental；看板 Agent 默认拦截裸全量）
npm run train:run        # 单飞基线集中测试列车（签发 local-deploy 可复用的绿灯收据；失败归因见 train:triage）
npm run web:typecheck    # web-ui 独立 tsconfig，改前端/共享契约必跑
npm run build && npm run dogfood -- --project <repo> --port auto   # 验证打包态行为
```

- `npm test` 是 `test:guarded`（AST 策略 + mutation canary + 宿主并发闸门），**禁直接 `npx vitest`**。日常优先 `check:task` / `test:affected`；`KANBAN_TASK_ID` 会话默认拦无文件过滤的全量套件（确需全量用 `check:full`/`test:full`/`web:test:full`），RVF 审核席（`KANBAN_RVF_REVIEWER_SESSION=1`）硬禁全量。默认紧凑输出（`KANBAN_TEST_OUTPUT=compact`，查通过日志用 `full`）。web-ui：`npm run web:test` / `npm --prefix web-ui run e2e`；桌面壳：`npm --prefix packages/desktop run typecheck|test`。分档细则见 `test/README.md` 与 `docs/mainline-test-train-and-resource-gated-testing.md`。
- **写前查 realpath**：验证构建须隔离 `dist`、`web-ui/dist` 并设 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY`。装依赖前跑 `node scripts/check-worktree-write-paths.mjs install . web-ui packages/desktop`，隔离 `node_modules`、包（含 `@scope`）、`.bin` 及入口外链，防 npm 改写或清空主仓依赖。
- **主仓 `node_modules` 不随快进更新**：把改动 `package.json`/lockfile（根/`web-ui`/`packages/desktop`）的提交合进本机 main 的一方，随即在主仓跑增量 `npm install`（不用 `npm ci`）并核对 lockfile 未改写；同步 main 发现落后时有授权就去主仓补装，否则在任务目录独立安装并汇报。同版本号的 Git 依赖换 SHA 时，直接增量安装可能只更新隐藏锁文件、不换包内容，列车的依赖预检也认不出。须先确认安装授权与软链归属，将该包及其对应的 `.bin` 入口移至工作树外备份，再增量安装、核对锁文件与入口执行权限并复测，失败还原，通过后清理备份。
- 测试隔离：真实 git 测试只经 `test/git-repository-mutation-safety/isolated-git-test-workspace-fixture.ts`；tmux 测试只经 `isolated-test-owned-tmux-server.ts`（禁 `kill-server`，派生 env 须清 `TMUX/TMUX_PANE`）；runtime 子进程在 `afterEach` 显式回收；计时/资源阈值按 `test/README.md` 用两档等待，不用宿主 CPU 争用放过失败。
- pre-commit（husky）为纯静态：`biome check --staged`；涉 `test/` TS 跑 `test:policy`；涉根代码/配置跑 `typecheck`。

---

## 上下文卫生

- **多文件或宽范围调研先派 subagent**：需读 ≥3 个大文件、跨目录追踪调用方或扫描日志/转录时，委派 `research` subagent，要求仅回传 ≤1,500 字结构化结论与 `file:line` 指针，不把原始长文本带回主会话。
- **先定位再窄读**：查大文件先用原生搜索工具或 `grep -rn ... | head -n 40` 定位行号，再用带 `StartLine`/`EndLine` 的 `read_file` 读局部（≤250 行）；单轮避免并行全量读 >3 个大文件。
- **禁盲读截断输出文件**：命令输出被截断落盘 `.system_generated/steps/*/output.txt` 时，**禁止**整文件 `read_file`；应改写命令加过滤/上限重跑，或仅提取少量目标行。
- **内联脚本聚合封顶**：排查用 shell / Python 脚本必须先统计聚合、把 stdout 封顶在 ≤3 KB，禁止直接打印原始大 JSON、整份 diff 或转录全文。
- **CLI 优先紧凑模式**：日常查询直接用 `kanban` 默认紧凑输出与 `task list --summary`；仅排查被省略的原始诊断字段时再加 `--verbose` 或 `--include-prompt-structure`。
- **程序化等待，禁 LLM 手动轮询**：等长测试/构建/评审/锁释放禁短超时反复 poll 或定时 schedule 空转；跨重启走 `task command-execution`，会话内用原生后台 watcher 或长 `yield_time_ms` 确定性循环（仅完成/报错/停滞/超时交还模型）→ `docs/engineering-practices/records/avoid-llm-polling.md`。

---

## 架构 orientation

- **三层职责**：浏览器是控制面；本地运行时是长驻唯一真相源；执行层是 agent 本体。session/board 摘要经 `src/server/runtime-state-hub.ts` 推流至 `use-runtime-state-stream.ts` → `App.tsx`，**但 workspace diff 仍是定时轮询**。
- **外部工作流只存引用与观察快照**：`task external-workflow bind/get` 绑定原 Run，业务阶段与资格由所属 Plugin 判断 → `docs/task-external-workflow-run-references.md`。
- **两种可执行 transport**（`src/core/agent-catalog.ts`）：`pty_terminal`（`src/terminal/`）与 `acp_stdio_subprocess`（`src/acp-client-session/`，omp 可切换默认 PTY）；活会话读 summary 实际通道。
- **Cline 已彻底退役**：历史身份/存储字段只读保留，所有执行入口必须拒绝 → `docs/cline-agent-retirement.md`。**Droid 与 Kiro 保留接入、停更专属适配**，除非用户明确要求。
- **契约双点**：zod schema 在 `src/core/api-contract.ts`，procedure 绑定在 `src/trpc/app-router.ts`。web-ui 直接 import 运行时源码：纯类型加 `web-ui/tsconfig.json`；**有值引用须 tsconfig + vite.config + vitest.config 三处同步**。
- **续跑只用 `priorAgentConversationResumption`**：字段在场即续跑机制，`resumptionCause` 经 `src/core/prior-agent-conversation-resumption.ts` 策略表决定附带效果，不另加布尔。
- **Queue 是统一投递观察面**：主动消息先经 `managed-task-prompt-delivery-coordinator.ts` 登记，仅 `after_agent_turn` 进等待；显示元数据不写 `source`，受理≠送达 → `.plan/docs/queued-task-prompt-delivery-semantics.md` §12。
- **所属后台结果独立接续**：核验归属后其他等待不拦当前结果，只解除本执行等待，恢复指纹排除自身 park 时间戳 → `docs/task-owned-command-execution-and-result-delivery.md`。
- **前端与浮窗**：`web-ui/src/App.tsx` 是组合根，行为先查 `web-ui/src/hooks/`；独立填写窗由页面级宿主持有，保存绑定打开时归属 → `docs/non-modal-floating-form-windows-and-retained-sessions.md`。
- **任务概况与进展分开**：独立 `taskDescription` 不盖 Initial Prompt，更新带读取版本；Progress 增量记阶段结果，不因换阶段推断成功 → `docs/task-description-and-work-progress.md`。
- **格式与 lint 硬边界**：tab 缩进、indentWidth 3、lineWidth 120；其余规则由 biome 与 `grit/*.grit` 强制（禁 `@clinebot/*`、禁 `src/` `console.*`/`process.exit`/解构 `process.env`、`src/commands/**` 写动词一律走 runtime procedure，禁直写 board/sessions/关系账本/PDV `verifiedAt`）。

---

## 铁律（每条均踩出过事故；只留承重不变式 + 指针）

- **禁隐式登记项目**：任务命令/普通启动仅解析已有归属；Agent 新增须路径预览与用户授权；重复项目先迁后注销，禁删除代合并 → `docs/duplicate-project-registration-and-task-preserving-consolidation.md`。
- **独立 PTY host 偏好与归属分开**：关闭新托管仍接回存量；只读诊断不抢 controller；非托管活会话默认等自然结束 → `docs/agent-session-pty-host-persistent-enablement-and-deployment-continuity.md`。
- **Codex 配置与会话存储分开**：桥接原生配置并隔离历史/SQLite；旧 writer 只保全兼容，禁按目录年龄清除 → `docs/codex-profile-retirement-and-storage-preservation.md`。
- **facet 模型**：`turnOwner`/`liveness`/`userTurnKind` 是主真相，legacy `state` 纯派生。① 禁手写 `state:`（经 `updateSummary` 漏斗）；② 写入必为完整三元组；③ 决策经 `resolveSessionFacets`，**绝不读 `summary.state`** → `docs/session-facet-model.md`。
- **模态待答判据**：`session-activity.ts` 的 `MODAL_USER_DECISION_TURN_KINDS` 仅含 question / plan_review / permission / needs_input，**绝不含 `review`**（否则程序化投递永不落地）。
- **双时间戳与有效活动**：每会话独立维护活动与交棒观察（恢复不刷历史交棒）；有效活动须有会话归属与原生/协议语义证据（前置 hook/Enter/PTY 重绘不算）。推进时间综合全会话，Running/Cache/流转只按主会话 → `docs/agent-output-timestamps.md`。
- **Claude 粘贴与中断**：≥2.1.330 粘贴正文统一经 `claude-code-pasted-content-wrapper-unwrapping.ts` 还原；Esc 中断不发 hook，仅转录中断标记交还回合 → `docs/post-mortems/claude-code-pasted-content-wrapper-and-interrupt-delivery-2026-11-28.md`。
- **输入接受与 Codex 暂存/二次查询恢复**：输入接受不受工具历史预算阻塞，历史补证不重开回合（`docs/runbooks/prompt-submission-acceptance-reconciliation.md`）；Codex 暂存走原生桥接且写库失败非零退出，注入仍走 `turn/start`（`docs/codex-draft-stash-to-prompts.md`）；独立原生回合恢复只确证未写入条目，validator 须透传写入阶段（`docs/runbooks/native-independent-user-turn-before-submission-query-recovery.md`）。
- **PDV 结案只在服务端**（`src/deployment/post-deploy-verification-done-entry-gate.ts`）：进 Done 全走门禁，受门禁卡未勾项逐项带原因且**不写 `verifiedAt`**，判据键带 `workspaceId` → `docs/post-deploy-verification.md`。
- **工作区快照与完成事件恢复**：工作区 JSON 是已提交快照投影，读写识别快照日志与 `workspaceStateSnapshotCommitId`（`docs/filesystem-kernel-write-locks-and-workspace-state-snapshot-commits.md`）；普通主会话完成受理 ≠ 应用，回执与 facet 同提交（`docs/high-load-workspace-read-and-hook-lifecycle-event-recovery.md`）。
- **plan 与权限正交**：`startInPlanMode` 不得翻译成降权；harness 表达不了中间档时**只收紧不放宽** → `docs/adr/0002-plan-mode-permission-mode-orthogonal.md`。
- **Viewing System 与 Shelved**：范围=过滤、分组=分区（`viewing-system-task-section-grouping.ts`）、时间窗=取景，**禁按「范围×分组」分支**（`docs/viewing-system-scope-grouping-and-activity-window.md`）；Shelved 独立于 5 个真实 Stage，搁置卡禁自动移列（`docs/task-shelving-state-and-display-groups.md`）。
- **卡片动作双 handler 链**：当前项目（App 单点组装）与其他项目（`use-task-card-action-handlers-for-other-project-cards-…`）门控走 `buildTaskCardBusinessProps`；新增/改 per-card action、关系徽标与横幅**必须双链同步** → `docs/architecture.md`。
- **Done 卡只读工作台禁执行**：中断保留原列不得推结案；历史 query 不启 agent/不建 worktree；Findings/Prompts 不靠实时投影归属 → `docs/done-task-read-only-workbench.md`。
- **关系账本只追加不可撤销**（`~/.cline/kanban/inter-work-unit-relation-ledger/`）：验证须同时隔离 `HOME` 与 `KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT`（`dev:full` 默认已隔离），绝不对真实 HOME 造数据；改投影升 `RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION`。
- **跨实例入口与认领围栏**：来访实例只认 `peer-kanban-instance-ingress-procedure-classification.ts` 白名单，限定 ID `<实例>~<workspaceId>` 禁进本机路径拼接（`docs/peer-kanban-instance-access-and-unified-board.md`）；认领任一时刻至多一卡有执行资格，新执行/改工作树入口必经 `task-peer-instance-ownership-transfer-execution-gate.ts`，找不到/不可达/401 判未知，新协议字段预检后发（`docs/peer-kanban-instance-task-claim.md`）。
- **查卡恢复与移动端布局**：查卡恢复按执行归属判断，心跳不可读留未知态（`docs/architecture/task-lookup-query-execution-ownership-and-persistent-prompt-images.md`）；手机 Focus View 三处展开独立（`docs/mobile-focus-view-collapsible-controls-and-mouse-wheel-scrolling.md`）；后台终端估算用整页宽度防 Codex 1–3 列卡死（`docs/post-mortems/codex-mobile-background-startup-terminal-width-2026-10-19.md`）；Focus View 分区卡头有行内 + `FocusViewGroupHeaderRails` 孪生双渲染，状态交互须同步，滚动落点以 `stage-header-rail-geometry.ts` 为准。
- **隐式续跑目录与 Claude `/background`**：cwd-latest 限任务目录（`docs/runbooks/agent-conversation-resume-working-directory-isolation.md`）；Claude `/background`（或误触 ←）搬走会话须经 `claude-code-background-session-ownership-preflight-before-resume.ts` 预检，后台仅 idle+空框才收回（`docs/post-mortems/claude-code-background-session-resume-refusal-2026-10-07.md`）。
- **诊断只观察与状态域卫生**：stderr 镜像与告警档案（`src/task-incident-event-archive/`）只取证不参与决策（`docs/durable-retention-of-diagnostics-and-task-incidents.md`）；临时实验/转储禁写 `~/.cline/kanban/` 根或 `workspaces/<id>/`，任务内临时产物放 `.gitignore` 路径或 scratch。
- **环境边界**：终端 agent 检测/启动禁交互 shell（`zsh -i`）；headless 远端不引桌面 folder picker；Node 22 CI 挂起先查活子进程（`.plan/docs/node22-ci-hanging-tests-investigation.md`）。
- **订阅配额 Quota-Blind 隔离（f5026）**：状态与端口令牌独存 `~/.cline/kanban-quota-control-plane/`（0700/0600），绝不写 `process.env`、通用诊断日志或共享 WS；`subscriptionQuota.*` 分级校验浏览器会话或独立只读令牌，`biome.json` 静禁 Working Agent 路径导入，绝不自动消耗 `ResetCredit` → `docs/subscription-quota-observability-and-quota-blind-isolation.md`。
- **Exploratory Mode 宿主胶水**：核心图在独立包 `agent-conversation-exploration-thread-graph`，**本仓不重建 store/漏斗/作业**；turn 权威在 `conversation-turn-projection.ts`；findings 写点全落 `exploratory-findings-store.ts`（pending 非资产，reject 物理删）；原生会话身份只认 hook `session_id` 或预分配 UUID（绝不反推路径）；fork 参数启动时快照进 `agentSessionForkReplayLaunchArguments`；维护四道成本闸 + workspace+exploration 联合计账；分身 `AGENT_CONVERSATION_EXPLORATION_WORK_BRANCH_JOB=1` 短路 hook → `docs/exploratory-mode-host-integration.md` & `docs/agent-session-fork-prompt-cache-measurements.md`。

---

## 约定

- **TypeScript**：No `any` unless necessary；查 `node_modules` 类型、复用 SDK schema/helper；**NEVER inline imports**（禁动态/类型位 `import(...)`）；不降级代码消旧依赖报错，应升级依赖。
- **Git / GitHub**：本地提交属于正常工作流，只提交本卡范围内的改动。读 issue 必含全部 comments（`gh issue view <n> --json title,body,comments,labels,state`）。关 issue 用 `fixes #<n>` / `closes #<n>`。
- **架构**：避薄壳转发封装，优先抽领域逻辑；外部浮动标识（`latest` 等）不固化当前解析值；写自定义工具前评估成熟依赖。
- **web-ui**：Tailwind CSS v4 + Radix UI + lucide-react；**禁 Blueprint**、禁 `dark:`（恒暗）；本地 hook 优先 `@/utils/react-use`；样式用 Tailwind + `cn()`，tokens 以 `web-ui/src/styles/globals.css` `@theme` 为准；primitives 查 `web-ui/src/components/ui/`，toast 用 `sonner`/`showAppToast`。

## 参考文档（按需查阅）

| 文档 | 何时查阅 |
| --- | --- |
| `installation.md` / `DEVELOPMENT.md` | 安装、全局 link、dev/dogfood、tmux 与 hook 状态映射 |
| `docs/architecture.md` / `docs/cli-environment.md` | 系统图、所有权表、卡片双 handler 链、CLI/hook 环境变量 |
| `docs/task-assistance-api-provider-routing.md` | 辅助 AI API 主备路由、冷却、图片兼容与项目归属分析 |
| `docs/task-editor-floating-window-and-project-assignment.md` | 创建/Backlog 浮窗、迁移恢复、单轮分析 |
| `docs/task-editor-creation-submission-recovery.md` / `docs/visited-task-navigation-history.md` | 新建提交恢复、跨项目访问历史导航 |
| `docs/task-message-drafts-and-long-message-composer.md` | 任务消息草稿、长消息输入栏、发送去重与找回 |
| `docs/task-creation-origin-metadata.md` / `docs/task-initial-prompt-structured-markup.md` | 创始来源推导、结构化 Markdown 正文与查证 |
| `src/codex-native-session-control-host/` / `docs/codex-*.md` | Codex 控制宿主、单次重启参数、隔离存储、配置同步与 plugins |
| `docs/remote-access-via-tailscale-serve.md` / `docs/terminal-io.md` | Tailscale 远程访问、终端 visibility 协议与 PTY/argv 安全 |
| `docs/task-list-git-query-scope-caching-and-resource-verification.md` | 列表 Git 查询缓存、失效与资源对照 |
| `docs/subscription-quota-observability-and-quota-blind-isolation.md` | 订阅配额预测、1.5–2× 抗噪滞回、单主去重、Webhook 与五层 Quota-Blind 隔离 |
| `docs/post-deploy-verification-script-execution-attempt-supervision.md` | PDV 自动脚本 attempt 监督与无浏览器恢复 |
| `docs/task-conversation-transcript-document-reader.md` / `docs/automatic-agent-failure-continuation.md` | 文档阅读持久转录、网络/容量自动续跑 |
| `docs/user-utterances-and-decision-ledger.md` | 用户原话索引、决定编号与版本、派活依据、改口通知与提交部署前拦截（内容私密，不进提交） |
| `docs/prompt-library-agent-input-focus-handoff.md` | Prompt/Command 填入聚焦与手机页签交接 |
| `docs/agent-harness-kimi.md` / `docs/agent-harness-omp-acp.md` / `docs/agent-harness-cursor.md` | Kimi、OMP(ACP)、Cursor 接入差异与坑 |
| `docs/runbooks/` / `docs/adr/` / `docs/post-mortems/` / `.plan/docs/` | 跨层 runbook、ADR、事故复盘与大型历史计划 |
