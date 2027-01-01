# 多任务测试资源并发闸门、分层提速与基线集中测试列车设计

本文件记录多任务并行开发在测试阶段的阻塞根因、Phase 1 立即止血机制（资源并发闸门、隔离增量 `tsc`、`runtime-integration` 并行拆档、`npm run check:task` / `test:affected`、RVF 瘦身与 `base-branch-sync` 5 维适用性决策点），以及 Phase 2 基线集中测试列车（Mainline Test Train）与 Monitor AI 的长期契约。

## 现行交回入口

已协商 `task_validation_reuse_v2` 的 Remote-first（原 Public-first）任务按[工作版本与验证实绩](task-work-validation.md)交回。每次主线推进仍需 Agent 复核。列车红灯、不可用、水位落后或生产者未配置不重开无关任务的验证。核验缺项之前先查有效原件。原计划和第一版任务资格继续保留各自路由，以下五维矩阵的全量回落只适用于这些兼容入口。

[列车启动恢复与增量选测对照](mainline-test-train-controller-and-shadow.md)说明旧执行器回退、持久积压、告警与观察边界。完整验证仍是绿点与部署依据。

## 1. 背景与根因（2026-12-08 实测基线）

- 根测试集规模增至 784 文件（616 `precommit-safe` + 168 `runtime-integration`），其中 `runtime-integration` 较 2026-10 增长 4.2× 且全部 `maxWorkers: 1` 串行，导致单次 `npm run check` 膨胀至 43.8–44.3 分钟；
- 多个 task worktree（同机常驻数十个 worktree）与 RVF 审核席并发执行全量测试与 `tsc`，峰值 5 套件同跑、宿主 load average 达 30+，4 个并发 `tsc` 占 4.68 GB RAM，诱发大量高负载超时假红（如 `verification-script-runner.integration.test.ts` 的 10s `echo` 误报 `timed_out`）；
- RVF §1 并行跑全量屡次在 12 分钟中途被掐，未登录的 `claude` 席位每卡重复启动失败。

## 2. Phase 1：资源并发闸门与分层提速（已落地）

### 2.1 宿主机级测试与 `tsc` 资源并发闸门

- 实现位于 `test/utilities/host-test-resource-concurrency-gate.ts`，由 `run-test-projects-with-invoking-repository-mutation-canary.ts` 与 `scripts/run-resource-gated-command.ts` 接入。
- **跨实例共享锁根**：POSIX 默认 `/tmp/cline-kanban-host-test-gate-<uid>/`（可用 `KANBAN_TEST_RESOURCE_GATE_DIR` 覆盖），确保同一物理机上不同 `$HOME` / `$TMPDIR` 的多 Kanban 实例（生产、`dev:full`、dogfood）与全部 worktree 共享同一物理资源闸门。
- **四类资源池**：
  - `heavy-test`（默认容量 `1`，`KANBAN_TEST_HEAVY_SLOT_LIMIT`）：根全量套件（`check:full` / `test:full`）、`runtime-integration-serial`、含串行清单的调用及宽范围根集成测试；独占持有期间向子进程注入 `KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE=1`。
  - `medium-test`（默认容量 `1`，`KANBAN_TEST_MEDIUM_SLOT_LIMIT`）：`web:test:full`、`web:test related`、> 12 文件的 `web:test`、纯 `precommit-safe` 关联/目录/批量/全单测（含 `npm run test:precommit` 与 `check:task` 的受影响单测）及 > 12 文件的显式非串行隔离并行集成测试（`--project runtime-integration-parallel` 或 `check:task` 选中的非串行集成集）；不注入 `KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE`（保守 `maxWorkers: 2`），彻底消除 25+ 分钟根全量或主干列车对并行任务卡 `web:test` 与 `check:task` 的队头阻塞。
  - `light-test`（默认容量 `3`，`KANBAN_TEST_LIGHT_SLOT_LIMIT`）：显式指定 ≤ 12 个非串行测试文件的定向运行及小范围并行集成测试。
  - `typecheck`（默认容量 `2`，`KANBAN_TEST_TYPECHECK_SLOT_LIMIT`）：根与 `web-ui` 的 `tsc --noEmit`。
- **关键保护**：FIFO 票据排队、结构化高优先级插队（`heavy-test` 内 1–3 个显式串行测试文件自动标为 `priority=high`，配连续 3 次插队后强制放行队首 `normal` 的防饿死计数 `priority-state.json`）、分层退避轮询（`high` 队首维持 `500ms`，`normal`/非队首按 5s→`1000ms`、30s→`2000ms` 退避）、死 PID + 进程启动时间签名自动回收、排队超 2 秒向 `stderr` 打印持有者状态、隔离测试子进程自动注入 `KANBAN_TEST_RESOURCE_GATE=off` 并清理 `KANBAN_TEST_RESOURCE_PRIORITY` 防自锁与泄漏、支持 `KANBAN_TEST_LOW_PRIORITY=1` 降低后台测试优先级。
- **全量根测试三阶段间歇放槽**：无参全量入口（`npm test`、`test:full`、`check`、`check:full`）在 `extraArgs.length === 0` 时按 `precommit-safe` → `runtime-integration-parallel` → `runtime-integration-serial` 三段顺序执行并在段间释放 `heavy-test` 槽位，既保留每段独占 worker（4/3）且零干扰 `medium-test`，又允许等待中的高优短串行或 `local-deploy` 前台协议冒烟在段间迅速插入；主线测试列车（`train:run`）的 `root-tests` 阶段同样按 `STAGED_FULL_ROOT_TEST_PROJECTS` 显式分三段调用 `npm run test:full -- --project <proj> --reporter=default --reporter=json --outputFile=<tmp>/<proj>.json`（每段独立报告、段间释放 `heavy-test` 并校验树 OID 与环境未漂移，三段合并结果后仅全绿才签发整树共享收据）；其他带 `--outputFile` / `--shard` / `--project` 的调用保持单次执行不覆盖报告。
- **隔离增量 `tsc` 缓存**：`scripts/run-resource-gated-command.ts` 为 `typecheck` / `web:typecheck` 自动附加 `--incremental --tsBuildInfoFile ~/.cline/kanban-test-ephemeral/tsc-cache/<worktreeSha1>/<project>.tsbuildinfo`（位于工作树外，不触发 mutation canary）。

### 2.2 `runtime-integration` 并行/串行拆档与向下兼容

- `vitest.config.ts` 将原 `runtime-integration` 拆分为：
  - `runtime-integration-parallel`：独立 temp dir + 随机端口的隔离集成测试，`fileParallelism: true`，独占 `heavy-test` 且核数 ≥ 6 时 `maxWorkers: 3`（否则 `2`）；
  - `runtime-integration-serial`：由 `test/runtime-integration-serial-files.ts` 显式列出（tmux、真实 PTY host、Playwright 浏览器、打包态运行时、canary 与墙钟/RSS 绊线），保持 `fileParallelism: false, maxWorkers: 1`；
  - `precommit-safe`：独占 `heavy-test` 且核数 ≥ 8 时 `maxWorkers: 4`（否则 `2`）。
- **100% 向下兼容**：`run-test-projects-with-invoking-repository-mutation-canary.ts` 自动把旧参数 `--project runtime-integration` 展开为 `--project runtime-integration-parallel --project runtime-integration-serial`，所有既有脚本、CI 与单文件命令无需修改。

### 2.3 受影响检查（Tier 1：`npm run check:task` / `npm run test:affected`）

- 实现位于 `scripts/run-affected-checks.ts` 与 `test/affected-integration-test-mapping.ts`：
  - 基于 `git ... -z` 计算变更集并显式区分 Git 探测降级与空变更；正常状态下仅对变更的 Biome 覆盖文件定向执行 `biome check --no-errors-on-unmatched -- <targets>`（无覆盖目标跳过，命中全局配置/Git 降级/超 150 文件自动回退全仓）；
  - 双轨解析前端依赖图：`web-ui/tsconfig.json` 完整依赖图驱动 `web:typecheck`，而 `web-ui/vitest.config.ts` 的 TypeScript AST 运行时别名 + `web-ui/src`/`vitest.setup.ts` 非类型相对导入图驱动 `web:test related`，彻底消除纯后端文件经纯类型 `@runtime-trpc` 误触 `web:test`；
  - 根项目先以 TypeScript AST 运行时反向依赖图（过滤 `import type`/`export type`，并识别 `vitest.config.ts` 全局 `setupFiles` 触发项与已删测试路径）估算 `precommit-safe` 扇出：未超预算（默认 60 文件，支持 `test/mainline-test-train-policy.json` `tier1MaxAffectedPrecommitFiles`、`KANBAN_CHECK_TASK_MAX_PRECOMMIT_FILES` 或 `--max-precommit-files`，`0` 表示不设上限）时走 `vitest related --project precommit-safe`；命中高扇出或全局 `setupFiles` 超预算时，按「直接改动实存测试（永不截断）→ 非枢纽聚焦依赖（阻断未改动高扇出枢纽穿透）→ 枢纽直接单测 → 其余传递依赖」收敛至预算上限并在汇总中明示溢出数；领域映射的集成测试在计划阶段按「并行（`runtime-integration-parallel`，走 `light-test`/`medium-test`）与可执行串行（`runtime-integration-serial`）」分开执行，并以严格 fail-closed AST 跳过当前环境/平台下全部用例必跳的 env-gated / 异平台串行测试（不排挤 20 文件上限、不入 `heavy-test`）；`web:test related` 保持精确关联执行；
  - 全局 `test/vitest-setup-diagnostic-event-journal-isolation.ts` 保持零 `src/**` 静态导入与零动态 `import()`，由两个默认 SQLite 档案库在同步实例化时主动登记进程级 closer，大幅消除 800+ 文件的 `setup` 开销。
  - 根 `package.json` 以本次 merge-base 与工作树内容比较。仅修改脚本或描述等无关字段时，保留网页类型检查，由其他改动决定网页测试范围。依赖、引擎、模块解析或 Vite 和 Vitest 读取的根版本号变化，以及基准缺失、读取或解析失败，仍触发网页全量。交回规划器复用这项判断，列车和部署收据的输入保持原样。
  - 结构化计划保留 `highBlastRadiusMatches`、`platformSpecificMatches` 和完整溢出清单。交回规划器提示高扇出和平台缺口，Tier 1 汇总报告超预算项。双方共同影响的补跑结果仍由交回规划器报告。
- 配套慢测试分析工具：`npm run test:profile:slow`（`scripts/profile-vitest-slow-files.ts`）。

### 2.4 RVF 瘦身、席位不可用缓存与审核席硬拦截

- `launch-rvf-reviewer.mjs` 增加本机短 TTL 不可用缓存（默认 `~/.cline/kanban-test-ephemeral/rvf-seat-availability-cache.json`，TTL 30 分钟，支持 `--force-recheck-seat` 复探，成功交付自动清除）；
- `launch-rvf-reviewer.mjs` 在 `buildReviewerEnvironment` 中剥离 `KANBAN_ALLOW_FULL_TEST_SUITE` 并强制注入 `KANBAN_RVF_REVIEWER_SESSION=1`；
- `cline-kanban-simplified-review-and-validated-fix/SKILL.md` 取消 §1 与审核并行跑全量，改为先过 Tier 1 再派审核，并在审核 prompt 中约束只运行与改动相关的局部测试。

### 2.5 全量重型测试默认可达性护栏

- 由 `test/utilities/host-test-resource-concurrency-gate.ts` 的 `evaluateFullTestSuiteExecutionGuard` 统一裁决，在 `scripts/run-resource-gated-command.ts`（`check` / `check:full` / `test:full` / `web:test` / `web:test:full`）与 `run-test-projects-with-invoking-repository-mutation-canary.ts`（根 Vitest 入口）前置执行，命中拦截直接以退出码 `2` 快速失败（不耗费 biome/tsc/闸门排队时间）：
  - **简化 RVF 审核席（`KANBAN_RVF_REVIEWER_SESSION=1`）**：最高优先级硬拦截一切无文件过滤的全量套件（含 `precommit-safe` 与 `*:full` 入口），仅放行显式文件/目录测试与 `vitest related`；`check:task` 在命中配置变更触发全量 `web:test` 时亦自动跳过；
  - **看板任务 Agent 会话（`KANBAN_TASK_ID` / `CLINE_KANBAN_TASK_ID` 在场且非 CI、非 `KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID`）**：默认拦截无文件过滤的 `npm run check`、`npm test`、`npm run test:integration*` 与 `npm run web:test`，放行 `npm run check:task`、`npm run test:affected`、`npm run test:precommit` 与显式全量入口 `npm run check:full` / `npm run test:full` / `npm run web:test:full`（或 `KANBAN_ALLOW_FULL_TEST_SUITE=1`）；
  - **普通人工终端、CI 与本机部署编排验证**：完全豁免，保持原有调用习惯不变。

### 2.6 策略契约与 `base-branch-sync` 5 维适用情形决策点

- 本仓在 `test/mainline-test-train-policy.json` 声明机器可读策略（已随 Phase 2/2.1 正式启用 `"enabled": true`，并包含契约快门、防抖窗口与 `alertRemediationDispatch` 告警自动处置配置）；
- 全局 `base-branch-sync` skill 在 `references/mainline-test-train-applicability-decision.md` 定义 5 维适用情形决策矩阵（基础设施与授权前提、改动影响面与隔离度、并发吞吐与成本收益、可归因性与耦合风险、分支拓扑与平台覆盖匹配度），供 Agent 在锁外构造 `--validation-plan` 时决定 `defer_heavy_to_train` 或 `inline_full_before_handback`。

## 3. Phase 2：共享验证收据池、断点增量账本、基线集中测试列车与 Monitor AI（已落地启用）

Phase 2 已在本仓落地并将 `test/mainline-test-train-policy.json` 置为 `"enabled": true`：

1. **共享验证收据池与子树 OID 0 秒复用（`src/validation-cache/shared-validation-receipt-store.ts`）**：
   - 默认落盘 `~/.cline/kanban-test-ephemeral/shared-validation-receipts/`（支持 `KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR` 覆盖），按 `<environmentKeySha256>/<suiteScope>/<targetFingerprintSha256>/<receiptId>.json` 无锁内容寻址；
   - 环境指纹按套件依赖作用域（`root` / `web` / `desktop`）绑定 `osPlatform`、`cpuArch`、`nodeVersion`、`nodeModulesAbi` 及所属子项目 `package-lock.json` 与 `node_modules/.package-lock.json` SHA-256（未装 `packages/desktop/node_modules` 的本地部署验证检出仍可 0 秒复用根与 `web-ui` 收据）；
   - `full-tree` 绑定与 `local-redeployment` 字节级一致的 `treeOid` + `contentManifestSha256`（用于 `typecheck`、`web:typecheck`、`lint`、`root-tests`）；`web-ui-subtree` 专为 `web:test` 服务，绑定 `web-ui` 树 OID、由 `web-ui/vitest.config.ts` 解析的真实运行时 `@runtime-*` 与跨目录相对导入传递依赖（零 `typescript` 依赖、排除纯类型 `@runtime-trpc`）以及共享包装脚本/配置摘要（改动任一共享运行时契约或门禁脚本立即失活，纯后端改动则 0 秒复用 `web:test`）；
   - 查验严格 fail-closed：校验 schema、`gitCommonDirectory`、环境指纹、目标树/子树指纹与 `stdout`/`stderr` 日志 SHA-256，同键存在更新的失败结论时拒绝回退复用旧 `passed`；
   - `.codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs` 与 `src/deployment/local-redeployment-preparation.ts` 已原生支持发现、密码学校验并 0 秒复用列车产出的 `cline-kanban-shared-validation-receipt`（整树与 `web-ui-subtree`）；
   - `scripts/run-resource-gated-command.ts` 为干净工作树下的无参子步骤（`typecheck`、`web:typecheck`、`web:test`/`web:test:full` 与 `test`/`test:full`/`check:full` 的 `root-tests` 子步骤）接入子步骤级安全收据复用与签发（晚于全量护栏；`check:full` 绝不用 `root-tests` 跳过 `biome`/`typecheck`；`root-tests` 遇任一 opt-in 测试开关 env 或 `dist/cli.js` 在场即按 fail-closed 拒绝读写；三阶段每段前后校验树与环境防 ABA；中断/守卫/漂移绝不写 `failed` 投毒；`local-deploy`/`train`/`incremental`/`triage` 派生子进程统一注入 `KANBAN_SHARED_VALIDATION_RECEIPTS=off` 杜绝双层缓存）。
2. **修复循环断点增量全量补测账本（`src/validation-cache/incremental-full-suite-ledger.ts`、`scripts/run-incremental-full-check.ts`）**：
   - 入口：`npm run check:full:incremental` / `npm run test:full:incremental`（支持 `--ledger <id>`、`--reset`、`--dry-run`）；
   - 逐 project 通过 Vitest JSON reporter 落盘文件级通过/失败记录（fail-closed：报告缺失文件不推定通过）；
   - 修复循环中优先快败重跑上轮失败文件，再按「纯测试文件改动仅重跑改动测试 / 源码改动走运行时 AST 反向图 + 领域集成映射精确失活 / 全局测试配置与环境变化保守整套重置」收敛重跑范围，`web:test` 命中 `web-ui-subtree` 收据 0 秒跳过；
   - 诚实区分 `direct-full-tree`（仅 0 结转直通时签发共享收据）与 `incremental-composite`（复合证明口径，不冒充单树直通收据）。
   - 交回前直通全量若仅因 `dist/cli.js` 在场受阻，先在原工作树单独跑由打包产物触发的串行用例，须有实际通过的断言。再在同一提交的临时 detached 工作树执行默认根套件，按列车规则挂接依赖，不挂接 dist。原树保留静态检查、Web 测试和账本归属。打包态补测不计入默认套件的通过数或收据日志，失败、中断或漂移均阻止签发。新增随本地打包产物自动启用的用例时须同步更新补测范围。
   - 候选脏、存在 opt-in 开关、隔离失败或依赖及测试清单不等价时，仍在原树执行检查并输出拒签原因。只有默认套件通过验证才能按整树和环境指纹供列车复用。普通全量与增量共用这一策略。打包摘要单独核实，排队中换包用最新产物，运行中换包则不沿用该段结果。账本 v2 读取旧版逐文件实绩，缺少摘要只补当前打包专项。
3. **基线集中测试列车与分平台水位（`src/mainline-test-train/`、`scripts/run-mainline-test-train.ts`）**：
   - 入口：`npm run train:run` / `npm run train:status` / `npm run train:triage`（独立 producer，可直接运行或交由通用 `task command-execution` 托管，不在 Kanban 运行时内置调度器）；
   - 执行槽锁隔离新旧目标；在独立 detached worktree（`~/.cline/kanban-test-ephemeral/mainline-test-train/<repoKey>/worktrees/<platformKey>[-overlap]`）合批验证 `main`，不污染主工作区及任何任务 worktree；
   - 按 `platformKey` 独立落盘水位槽位文件（`watermarks-<baseRef>/<platformKey>.json`，防跨平台 RMW 覆盖，仅全部必跑阶段通过时推进 `last_green_<platform>_sha`，失败绝不推进），触发器可在发车前对同提交返回 `already_green`，已进入第 6 阶段则必须实跑打包集成；失败时在释放执行槽前完成排抖与归因，防并发列车改写隔离 worktree；列车跑根全量走 `heavy-test(1)` 期间，并行任务卡的 `web:test` 与 `check:task` 继续在 `medium-test(1)` / `light-test(3)` 顺畅执行。
4. **Monitor AI 2/2 排抖、多源归因、选项 A 自动处置调度与冷却补派（`src/mainline-test-train/mainline-failure-triage-and-attribution.ts`、`src/mainline-test-train/mainline-train-alert-remediation-dispatcher.ts`、`.codex/skills/cline-kanban-mainline-test-monitor/SKILL.md`）**：
   - 隔离复跑失败文件 2 次：`0/2` 判定疑似抖动/跨文件污染（若位于 `runtime-integration-parallel` 给出迁入 `test/runtime-integration-serial-files.ts` 建议，禁止错怪无辜提交）、`1/2` 判定偶发抖动、`2/2` 进入隔离 worktree `git bisect` 二分定位 `firstBadCommitSha`；
   - 责任归因按「跨机 `Kanban-Origin-*` commit trailer → 本机 `task-commit-integration-provenance.json`（先精确 SHA 再 `stablePatchId`）→ 本机本工作区任务写下的部署影响声明（git notes）→ `commit_only`」依次解析；首坏提交带入的全部声明写进归因报告旁的 `<runId>.deploy-impact.json` 与修复任务，认定条件见 `docs/cross-device-git-sync.md`；
   - **选项 A 处置路由与外部自动调度**：严格保持外部 local producer 边界（所有写动作仅经 Kanban CLI 调用，不侵入运行时核心、不直写 `~/.cline/kanban/` JSON；派生 CLI 子进程前自动剥离 `KANBAN_TASK_*` 与各 Harness 会话身份环境变量防污染只追加关系账本），CLI 路径按 `KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH` → 主仓库 `dist/cli.js`（配已验证的 Node）→ `PATH` 中 `kanban` 依次解析，不可用时 fail-closed 记录 `failed`：
     - `dispatch_back_to_active_task`：本机活跃非 `Stop` 原卡的深层业务回归，先经只读资格预检实时核验权威 `Stop`/跨机围栏/列状态/搁置态，再经 `kanban task message --source cli --deliver-when-agent-idle --max-wait-for-agent-idle-ms 3600000 --idempotency-key <key>` 幂等回派；严格区分已确认送达（`delivered_*`）、排队待确认（`accepted_pending_submit_confirmation`，按冷却期幂等对账直至终态收敛）与拒绝/失败（`delivery_failed` 或缺失状态 fail-closed）；
     - `auto_fix_in_isolated_worktree`：浅层确定性故障或原卡已 `Done`/迁出/无活跃卡，先经只读 `kanban task list --include-moved-out` 按失败快照指纹去重（含已迁出对端实例的未结案卡，命中直接返回 `reused_existing` 绝不重复建卡；若上次建卡/启动半途失败滞留在 `backlog`/`in_progress` 且从未成功启动则仅补调 `task start`），未命中时按 `task create --preview` 取 `resolvedSettingsFingerprint` → `task create --expect-resolved-settings-fingerprint` 幂等创建 1 张 Monitor 修复卡，并按策略 `autoStartMonitorFixTask` 决定是否随即调用 `task start` 唤醒；
     - `escalate_to_user`：显式 `Stop` 卡、搁置/非活跃列卡、跨机远端深层回归、跨文件污染/抖动或状态不可读时，不自动建卡或派修，落盘清晰 `escalated` 升级回执防静默丢失与风暴。
5. **多机 / 多 Kanban 实例边界**。每台物理机各自运行本地并发闸门与本机列车。跨机合入通过 `Kanban-Origin-*` trailer 保留来源 `instanceId / workspaceId / taskId`。命中 `platformSpecificPathGlobs` 时记录本机未覆盖的平台，照常选取受影响测试。例如在 macOS 上修改 Linux 专用代码，仍需 Linux 环境才能验证对应行为。路径本身不要求交回前全量，宿主未获列车支持、显式全量等原有条件仍生效。

## 4. Phase 2.1：契约快门分层、确定性验证规划器与防抖 Producer 闭环

针对多任务并行 `base-branch-sync` 普遍落入 `inline_full_before_handback`、纯后端契约改动陪跑 `web:test:full`、以及无常驻 Producer 导致列车空转的问题，Phase 2.1 补齐以下能力：

1. **策略精准分层（`test/mainline-test-train-policy.json`）**：
   - 将日常高频的 `src/core/api-contract.ts`、`src/core/*-contract.ts`、`src/trpc/app-router.ts` 从强制全量的 `highBlastRadiusPathGlobs` 迁至 `contractFastGatePathGlobs`，配套 `contractFastGateRequiredTests`（入站过程守卫 + CLI 写动词守卫，<15s），使交回前强制全量命中率由 ~55% 降至 ~17.5%。
   - **契约枢纽 BFS 屏障同步（已闭环）**：`scripts/run-affected-checks.ts` 的 `isHighBlastRadiusHub` 已同步读取策略的 `contractFastGatePathGlobs`（且不污染强制全量的 `highBlastRadiusMatches`），为直接导入数 `<60` 的 `src/core/*-contract.ts` 等契约文件恢复 Priority 1 BFS 枢纽屏障。
2. **确定性验证规划器（`npm run sync:plan-validation` / `npm run sync:tier1-contract-gate`）**：
   - 实现位于 `src/mainline-test-train/base-branch-sync-validation-planner.ts`、`scripts/plan-base-branch-sync-validation.ts` 与 `scripts/run-sync-tier1-with-contract-guards.ts`。
   - 须在 `base-branch-sync` **完成吸收与 WIP 边界验证之后（锁外）**调用，输出带 `candidateBinding`（`baseRef`、`fixedBaseCommitSha`、`candidateHeadSha`、`candidateTreeOid`、`policySha256`、`worktreeDirty`）的 `validation-plan.json`；命中 `contract_fast_gate` 且有未覆盖契约护栏单测时通过 `sync:tier1-contract-gate` 原子串联 `check:task --base <fixedBaseCommitSha>` 与护栏单测，防止通用授权模板跳过护栏。
   - 未协商工作版本时，维度 1 对 Producer 运转采用严格 fail-closed：仅当已加载且目标仓库与 `baseRef` 精确匹配的 `launchd` 代理或调用方显式传 `--allow-bootstrap-trigger` 承诺落地后触发时，才允许 `defer_heavy_to_train`。
   - 独立拆分 `webTypecheckAffected` 与 `webRuntimeAffected`（基于 `web-ui/vitest.config.ts` 真实运行时值引用别名与相对导入，严格排除纯类型 `@runtime-trpc`），消除纯后端契约卡陪跑 `web:test:full` 与 `check:task` 后重复 `web:typecheck`。
   - 如实报告 `checkTaskEntersHeavyTestPool` 及命中的 `RUNTIME_INTEGRATION_SERIAL_FILES`；落入 `inline_full_before_handback` 时默认优先推荐带稳定 `--ledger` 的 `npm run check:full:incremental`（纯后端附 `--skip-web`），与 `base-branch-sync` 漂移 Fail-Fast 配合消除快路径活锁。
3. **原生运行时 ABI 实探护栏（`src/mainline-test-train/native-runtime-abi-guard.ts`）**：
   - `sync:plan-validation`、`train:run`、`train:triage`、`train:trigger` 启动前统一校验 `engines.node >= 22` 并通过 `new Database(":memory:")` 实探 `better-sqlite3`（不硬编码 ABI 127），错配即以退出码 `2` fail-closed 并提示本机候选 Node 路径；`train:status` 只读不阻断并输出 `runtimeCompatibility` 与跨平台水位提示。
4. **防抖基线测试列车触发器与 `launchd` 运维（`npm run train:trigger` / `npm run train:launchd`）**：
   - `src/mainline-test-train/run-mainline-test-train-with-auto-triage.ts` 抽离共享执行入口，供 CLI 与防抖触发器共用（完整保留 `onFailureInsideLock` 2/2 排抖、provenance 与 fail-closed Stop 核验）。
   - `src/mainline-test-train/mainline-test-train-debounced-trigger.ts` 复用 `acquireSqliteKernelLock`（`.lock.sqlite` OS 内核锁 + 只读 `.owner.json` 侧车）、入口 含 `environmentKeySha256` 的 `already_green` 短路、90s 静默 / 300s 封顶防抖、`already_running` 有界退避跟进、`requestGeneration` + 释锁后双重复检防关闭窗口 TOCTOU、以及按 `<baseRefHash>-<platformKey>` 隔离的 `latest-alert` 持久化（含向下兼容的可选 `remediationDispatch` 派单回执）。列车失败写入 `open` 告警并在释锁后以独立 `alert-dispatch` 单飞锁执行一次选项 A 幂等自动处置并将回执原子写回 `latest-alert`（失败不影响列车状态落盘）；后续 `launchd` 巡检命中 `already_failed_recorded` 时，对已终态（`dispatched`/`reused_existing`/`escalated`/`skipped_disabled`）告警短路，仅对上次 `failed`（如 Kanban 运行时临时离线）且满足 `attemptCount < maxRetryAttempts` 并超过 `retryCooldownMinutes` 冷却期的告警执行一次轻量补派（不重跑昂贵列车），由 `test/mainline-test-train-policy.json` 的 `alertRemediationDispatch` 统一控制；`npm run train:status` 同步输出只读 `latestAlert` 字段便于运维秒级观测。
   - `scripts/install-mainline-test-train-launchd.ts` 提供 `render | install | uninstall | status`，生成含 `--import tsx`、`WorkingDirectory`、显式指定的 Node 优先且保留 `/opt/homebrew/bin` 的 `PATH`、`WatchPaths`（含 `packed-refs`）与默认 `StartInterval=300`（每 5 分钟检查待验目标和恢复条件，可经策略 `idleDispatchPolicy.launchdStartIntervalSeconds` 或 `--start-interval` 覆盖）的 LaunchAgent plist。

## 5. 发车、并发和中断恢复

**发车。** 触发器静默 90 秒合批，最迟 300 秒复读目标。排队前有新合入就重新核对当前主线，实际检出后按固定提交执行。当前目标和环境已有严格绿证、没有有效改动或只改未被测试消费的说明文档时跳过。AGENTS.md、技能、测试依赖与高风险路径不按普通文档跳过。普通自动发车从有效绿水位起累计 10 个有效提交（`idleDispatchPolicy.minimumEffectiveCommits`），红灯后从失败提交起累计。逐个计入有实际变动的非合并提交，排除空提交和仅改上述说明文档的提交。首次观察到待验改动满 360 分钟（`maxWaitMinutes`）也可发车，两种情形都要求与上次普通自动发车至少间隔 180 分钟（`minimumIntervalMinutes`）。按仓库、主线和平台记录，重启和后续提交不重置，状态查询和试运行不写入计时。高风险路径、普通待验积压和环境漂移均按普通规则合批。冷启动、祖先断裂、状态损坏或有证据的红灯复验可提前发车。查 `train:status` 的 `dispatchReadiness.delta` 可见有效提交数、等待起点和最早发车时间。旧策略中任务数、CPU、系统负载、最小行数和忙时开关不再参与准入。短窗防抖、Nice 和真实的宿主资源队列继续生效。恢复列车按 `train_recovery` 排队，不能绕过槽数限制。

**在途。** launchd 拉起独立进程组后退出，保留下一次巡检。正常运行由脚本推进。普通发车等待前车结束，并重新判断最新目标。底层执行槽仍可处理手动或停滞恢复请求，新目标至少间隔 30 分钟，同仓同平台最多两趟重叠。同一目标只有前车确已停滞时才能提前接替，前车失去发布资格，其他目标重试也须遵守间距，仍须有可用执行槽。前车已结束则沿用正常防抖。每个执行槽独占检出目录、进程组记录和归因过程，旧协议锁持有者未退出时不启用第二槽。发布用短锁复读最新运行，迟到结果保留在 runs，不能覆盖新提交。过期进程只在归属和启动时间均可确认时清理。

**证据。** 关联工作树的 common/config 由 Git 解析。仅豁免常规分支跟踪、用户姓名邮箱与部署跟进游标。远端地址和映射、未知键、执行语义、授权和专属 config.worktree 仍受保护。主工作树仍校验完整本地配置。HEAD、index、工作区内容或证据采集异常均拒签。真实业务失败记录为 failed。仅有信号、环境变化、报告缺失或 Canary 漂移时记录 aborted，不改平台槽位，不派业务修复。若干净分段先有可证失败，后续中断仍保留该失败，证据不全时禁止条件采纳。自动触发按树和根/Web 环境绑定，依次等待 5、15、30 分钟，之后每小时探测。

**状态。** `train:status` 查看 supervision、assessment 与 dispatchReadiness。运行中每两分钟更新心跳。待验且连续错过三次 5 分钟巡检、结案停滞、连续中断、工具缺失和持续 30 分钟的业务失败分别告警。阶段进展预算与心跳分开，检出 15 分钟、测试 120 分钟、归因 180 分钟、发布 10 分钟、结案 5 分钟。先看停在哪一步并检查工具和进程归属，勿盲杀前车。恢复后按新观察消警。Kanban 运行时只读项目告警快照，利用项目状态流通知已授权配对设备，离线显示最后观察，撤权隐藏。桌面和手机共用折叠横幅。

**回读与交回。** 见[私仓严格证据](cross-device-git-sync.md#跨设备复用测试结论)与[条件采纳接口](mainline-train-conditional-assessment.md)。远端绿证仅在匹配平台、环境、策略与远端提交链时消费，不能替代部署收据或抹除本机失败。落后水位可验证祖先时，超过 24 小时只提示补验。条件采纳由辅助模型在证据完整且风险允许时建议，交回门禁按分仓约定联调后启用。现行执行计划保留 v1 安全边界。

### 主线专机

在专机的主仓启用。先确认当前主仓已包含专机实现，已登记为运行实例的项目，已启用 Remote-first 并开启自动刷新，私有协调仓已逐机核验。对齐其他设备的 Node 26 精确版本、根和 Web 依赖，检查 Python 3.11+、tmux、Chromium。主机需保持用户登录且运行时和 LaunchAgent 可用。切换配置前等在途列车退出，避免测试期间修改 Git 配置。

```sh
git config --local kanban.mainlineTestTrain.dedicated true
npm run train:launchd -- install --base-ref main --node-executable "$(command -v node)"
npm run train:launchd -- status
npm run train:status
npm run train:trigger -- --dry-run
```

已正确加载默认 LaunchAgent 时可跳过安装。只有主仓本地单值开关对 main 生效。核对 `dispatchReadiness` 中 `dedicated=true`、`maxConcurrentRuns=1` 和仓库配置的合批阈值（默认 10 个有效提交或 360 分钟，普通发车间隔 180 分钟）。试运行和查询不主动刷新主线。关闭用 `git config --local --unset kanban.mainlineTestTrain.dedicated`，后续触发恢复仓库默认策略。无需改动受跟踪策略文件或重装代理。

空闲时沿用运行时 5 分钟刷新和 LaunchAgent 监听、巡检。专机省去首趟与接续的短防抖，仍须满足共享合批策略并取得跨机租约。自动、手动及部署候选列车在本仓同平台共用一个执行名额，停滞仍告警。在途新提交合并到下一趟。完车立即复查已核验远端主线，刷新失败时保留本趟结论并复查已同步的主线，未验的新提交留待下次巡检，实际发车仍须通过原有核验。连续三趟仍有待办时先释放协调锁和处理告警，再唤醒匹配主仓与分支的默认 LaunchAgent。手动列车正常结案也通过该代理唤醒。部署候选由支持交接的部署执行器在结论落盘和适用的派修结束后调用 `train:trigger -- --wake-after-train`，只刷新并唤醒代理。上线前失败由部署会话处理，旧执行器仍由周期巡检接续。已验证目标、同目标失败、环境问题和中断仍按原有规则处理。

真实部署另按[逐机配置与跟进部署](cross-device-git-sync.md)核实当前部署记录及本机用户登记的授权。专机开关不授权部署。验收记录自然触发的目标 SHA、运行 ID、严格绿证、另一台同环境设备的复用结果、deploy-ready 和专机部署执行 ID，核实实际服务版本、健康与活会话接回。通过实机验收后才可在各设备将 `kanban.crossDeviceSync.preferredValidationDevice` 配为专机的持久实例 ID。首选设备离线时允许其他合格设备接管，合批阈值保持一致。

## 6. 生产包真实浏览器验收与共享回执契约（Task 22928）

为阻止仅在真实生产构建挂载阶段触发的界面崩溃（如 `bfc8e769a` 的 React #185）穿透源码单测与 HTTP 200 冒烟，引入独立编排入口 `npm run verify:packaged-browser`（`src/deployment/packaged-browser-acceptance-runner.ts`、`scripts/run-packaged-browser-acceptance.ts`）与路径无关的纯数据契约 `PackagedBrowserAcceptanceReceipt v1`（`src/core/packaged-browser-acceptance-receipt-contract.ts`）：

1. **双层互补覆盖（10–15s）**：
   - **Layer A（模拟网络生产包 E2E）**：经轻量静态 SPA 服务（`web-ui/scripts/serve-packaged-web-ui.mjs`）托管真实 `dist/web-ui`，复用强化后的 `web-ui/tests/initial-board-snapshot-recovery.spec.ts`（含错误边界锚点/旧文案检测、`pageerror`/致命 `console.error` 拦截、正常费用摘要 JSON 响应与 `reload()` 后 `state_delta_v2` 实时增量校验）。纯前端资产行为，按 `webUiRuntimeAssetsSha256`（排除 `*.map`）+ 源码树 + 用例指纹跨平台/跨 Node 复用。
   - **Layer B（单条隔离真实服务浏览器冒烟）**：以白名单全量隔离环境（含 `KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS=1` 阻断空 `HOME` 回退读 macOS Keychain、独立配额与全部 Agent 凭据目录）和独立动态端口启动真实 `dist/cli.js`，在临时空 git 仓库夹具上端到端验证首屏挂载、无刷新真实 WS 增量更新及 `page.reload()` 刷新后再次实时更新（`web-ui/tests/packaged-runtime-live-smoke.spec.ts`）。同平台同 Node ABI 且 `distributionSha256` / `cliEntrypointSha256` 一致时 0 秒复用。
2. **一处验证、多方复用、绝不虚报**：
   - 普通任务卡 `check:task` 不跑生产包构建与浏览器验收。
   - **GitHub Actions（`.github/workflows/test.yml`）**：Ubuntu 与 macOS 双矩阵在 `npm run build` 后缓存并安装 Chromium 执行一次，上传结构化回执 artifact。
   - **主线测试列车（`train:run`）**：在既有 5 阶段源码测试完成且证据可信时运行第 6 阶段 `packaged-browser-acceptance`，使用 `KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY` 与 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY` 在工作树外隔离构建生产包（绝不污染工作树或触发 `root-tests` 的无 `dist/cli.js` 禁令），验收完毕立即清理临时构建目录，通过后才推进平台水位并写入 `receiptPaths["packaged-browser-acceptance"]`。
   - **缺浏览器或沙箱阻断 fail-closed**：返回结构化 `environment_blocked` 与原因码（`sandbox_blocked` / `playwright_package_missing` / `browser_binary_missing` / `browser_launch_unsupported`）并以非零码退出，绝不把跳过记为通过；同键存在更新的 `failed` 回执时阻断复用旧 `passed`。
   - 本机回执池位于 `~/.cline/kanban-test-ephemeral/packaged-browser-acceptance-receipts/<webUiRuntimeAssetsSha256>/<receiptId>.json`（`KANBAN_PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR` 可覆盖），契约预留 `machineId` 与 `issuerAttestation` 槽位供异机列车（4f4f3）与多机发布（dd5b7）直接复用。

### 6.1 每趟完整列车的打包集成检查

到第 6 阶段后只构建一次。先用同一份生产包执行 [清单](../src/mainline-test-train/packaged-targets.ts) 的 12 文件、25 条目标用例，再验收浏览器。浏览器两层缓存均命中也要实跑打包集成。沿用已有发车条件，不单独安排定时任务，日常 `check:task` 不启用这组开关。

- 源码工作树不放 dist。外置构建目录挂接候选的依赖，测试用白名单环境、临时 HOME 与独立账本。沿用依赖读锁、重型测试槽、进程组托管和 `test:guarded`，取槽和退出都核对源码及外置 CLI。真实 Codex、模型凭据及额外浏览器场景不在清单内。
- `train:run`、触发结果和 `train:status` 的 `integrationTests` 分列 source 与 packaged。executed 是通过加失败，skipped 包含按名称筛出的 filtered。正常打包组 25 过、0 败，另有可视化文件里 1 条浏览器用例被筛出。缺少历史证据显示 null。源码复用时 sourceRunId 指向实际执行它的列车。
- 逐项跳过原因和计数保存在列车状态根目录的 `integration-results/<runId>.json`。按运行编号绑定，既有 v1 运行记录、水位及遥测格式不变。原来的第 6 阶段名称继续保留，browserReused 只表示浏览器两层复用。
- 增删或改名时同步核对用例清单。混合文件必须逐条匹配。目标缺失、跳过、重复、空报告、退出码或产物不符都阻止推进水位。断言失败记入阶段和整趟失败文件，排抖及二分用对应检出的生产包和相同开关复验。缺少可比证据时保留未知，不能把裸跑跳过判为恢复。

## 7. 红灯恢复优先级、四维健康视图与增量账本精确失活（73fbe Phase 0–2）

1. **严格向后兼容与损坏 fail-closed**
   - 冻结全部既有 v1 `z.strictObject` 状态文件（`runs/*.json`、`watermarks-*/*.json`、`trigger-state-*.json`、`latest-alert-*.json`），确保并行存量任务工作树零破坏兼容；
   - 扩展可观测性与复验预算全部写入独立 sidecar：`runs/<runId>.telemetry.json`（记录 `triageStatus`、失败发布/归因起止时间、launchd `ProcessType`/`LowPriorityIO`/`Nice`/plist sha256 与宿主闸门等待摘要）与 `reverify-budget-<baseRefHash>-<platformKey>.json`；
   - `readPlatformMainlineTrainStateDetailed` 区分 `missing` 与 `corrupted`（含 `latestRunId` 悬挂引用），旧规划路径遇损坏返回 `dim1:state_corrupted` 并回落内联全量，绝不滑入冷启动。
2. **失败立即发布、四维纯函数健康视图与单飞复验解锁**
   - 列车完成可信失败判定后立即写入平台槽位 `latestRunId` 并在 telemetry sidecar 标记 `triageStatus=pending`，不再等待 37–85 分钟锁内归因结束才对外暴露红灯；
   - `deriveMainlineHealthAssessment` 作为规划器、发车器与 `train:status` 共用的单一纯函数四维派生器（最新失败事实、确定性回归范围、严格 `0/2` 完整性校验、以及直接由 Git `rev-list --first-parent <lastGreen>..HEAD` 派生的待验提交债务，拆出 `lastGreenAgeHours` / `redDurationHours` / `sinceFixLandedHours`）；
   - 强修复信号（失败测试文件及其 AST 正向被测源码闭包、已登记的非导入依赖、失败阶段诊断中明确指名的改动文件、显式 `reverify-for-run:` trailer）与经严格校验的同树 `0/2` 单次受限复验（冷却 + Write-Ahead 预算状态机 `eligible→reserved→started→passed|failed|interrupted`）均受控透传 `train_recovery` 优先级至 `heavy-test` 与 `medium-test`（与 `high` 合并计入防饿死计数，序为 `high > train_recovery > normal`）；
   - 同提交异机绿证与本机失败冲突或历史 Canary 误红时，仅允许受冷却和预算约束的复验。
3. **单一显式非导入依赖映射、安全子批次与红灯影子评估**
   - `src/validation-cache/non-import-root-test-dependencies.ts` 统一维护非 TS 资产的根测试消费者（修复 `AGENTS.md` / `docs/agent-guidance/**` 旧 `.md` 漏测，映射 `.agents/.claude/.codex` 已登记路径，并对 `web-ui/src/**` 与 `web-ui/vite.config.ts` 执行 ~25 个浏览器集成子集精确失活以保留 ~800+ 纯后端根测试结转；`web-ui/package*.json`、`biome.json`、`serial-files.ts`、`affected-integration-test-mapping.ts` 保持 L1 全局失活）；
   - `scripts/run-incremental-full-check.ts` 对 `runtime-integration-serial`（10 文件/批）与大批次 `runtime-integration-parallel`（24 文件/批）切分确定性子批次，显式锁死 `heavy-test` + `normal` 优先级并执行完整结构化 mutation canary 校验；`SIGTERM` 中止保留已完成子批次且不污染 `priorityFailedFiles`；历史轮次自动归档至 `.archive.jsonl`；
   - 规划器在 `dim1=train_red` 时使用截断前的未截断安全影响集合输出只读 `redPeriodShadowAssessment`（影子模式，不改变真实放行路由）。
   - 宿主闸门在 `<gateRootDirectory>/telemetry/wait-events.jsonl` 持久化结构化排队与持槽时长（零新增 `KANBAN_*` 环境变量，不破坏共享收据复用）。

## 固定提交的异机对照

一次性 `npm run train:compare -- --target-commit <40 位 HEAD SHA> --device <登记 ID>` 只比较两次冷执行。调度机保留正式验证、交回与发布决定。日常合批、优先复验和部署继续使用原入口。不要把此命令当成 launchd 消费承诺，或将报告放入收据池。

### 使用前提

- 仅支持两端使用同一平台 **darwin-arm64-node26** 或 **darwin-arm64-node22**。先核实设备身份与容量，取得源码传输及设备执行授权。设备登记、远端安装及常驻配置均由使用者在另行授权后完成。不能从别名推定硬件。不要在存有生产数据或凭据的账户执行不可信候选。临时 HOME 只隔离运行状态，无法提供操作系统级访问控制。
- 两端由可信操作员预置相同版本的本仓执行工具及依赖、相同 Node 补丁及原生 ABI、npm、Git、Python 3.11+、tmux、lsof 和独立 Playwright Chromium 目录。使用专用低权限账户，限制网络及文件权限，确保可无凭据安装锁定依赖。宿主闸门按 UID 工作，跨账户须在宿主另行隔离资源。
- 本机从干净的已审核工作树执行，HEAD 必须等于指定 SHA。双方预置仓库须已有共同远端基线的完整历史与可信的本地 origin/main 跟踪引用。工具不刷新远端。尚未推送的提交按交回历史检查规则审查整个增量，再用最多 32 MiB 的单引用 bundle 交付。敏感或无法检查的内容、缺少公共祖先、树或策略漂移均阻断。远端候选仅发送身份与计划。

### 私有登记与执行边界

在仓库外的 `~/.config/cline-kanban/` 按下表登记两个私有 JSON 对象。各路径为所在主机的绝对路径，配置及密钥应仅归该账户读写。严禁把密钥、生产环境配置或数据放入候选、配置正文和请求。

| 文件 | 字段 |
| --- | --- |
| 调度端 `train-compare.json` | `repository`、`dispatcher`、`device` 为项目及两台设备的固定 ID。另填 `seed`（本机项目主仓）、`browsers`、`host`、`user`、`knownHosts`（专用 SSH 主机公钥文件）和 `identityFile`（本机专用认证文件路径） |
| 执行端 `train-compare-worker.json` | 与调度端一致的三个 ID，另填执行机的 `seed` 与 `browsers` |

执行端只接受绑定该调度者的受限 SSH 强制命令 `kanban-train-compare-worker`，在可信工具目录直接启动 `node --import tsx scripts/compare-mainline-test-train.ts --worker`，禁终端、转发、额外参数和通用 shell。标准输出独占协议。调度端使用专用已知主机文件、禁 agent 转发。设备、仓库、平台握手一致后才发送候选。此协议不通过看板跨实例路由，不授予任务所有权。

### 结果与恢复

对照状态根目录为 `~/.cline/kanban-test-ephemeral/train-comparisons/`。两端各自在 `evidence/<attempt>/` 保留隔离收据和结构化记录，报告中的 `ticket.attempt` 可定位本次证据。原始日志不跨机发送。阶段命令与根测试分段参与握手校验，通过结论必须有三段实跑记录，测试策略提前拦截时保留明确的红灯和已完成分段。仅依赖安装期间将锁定的 GitHub SSH 地址改用匿名 HTTPS，私有依赖无法读取时按环境不可用处理。

每个账户同时只执行一趟对照。同目标重复请求返回 `already_running`。调度者在 `~/.cline/kanban-test-ephemeral/train-comparisons/` 保存按目标分开的最新代次及报告。不要单边清除代次文件。异机探测到闸门繁忙或一分钟负载达到逻辑核数的 85% 时跳过，本机照常排队。双向心跳 2 分钟，租约 15 分钟，整趟上限 6 小时。断线、Stop 或旧代次撤销后均不接受迟到结果。SIGINT/SIGTERM/SIGHUP 结束本次执行，硬崩溃后用原命令重新认领，原连接的结果不能重放。

两端分别在临时仓库独立安装依赖，运行根及 Web 类型检查、lint、Web 测试、根测试与打包浏览器验收。只返回阶段、耗时、失败文件、两次隔离复跑计数、基础设施标志和环境指纹。0/2、1/2、2/2 分别表示未复现、间歇与稳定复现，基础设施异常时不归责。无自动派修。桌面壳及其他平台需另外验证。只有两边均通过且完全匹配时命令退出 0，其他情况退出 2。`local_only` 表示保留本机结果，`incompatible` 表示环境不等价，`diverged` 表示结论分歧。任何退出码都不签发绿证或发布授权。

转入下一阶段前，另行授权后至少比较十个不同固定候选，涵盖通过、稳定失败、依赖变动与工具缺失，记录排队、传输、执行耗时和宿主资源峰值。逐项解释差异，注入断线、重派、过期、Stop，核实正式水位、收据、派修、发布及部署状态均未被对照污染。

## 8. 部署候选交由列车验证

main 上的全量测试只由列车执行一次，本地部署按共享收据消费结论。部署自己的全量保留为兜底。

- **指定提交**：`train:run -- --target-commit <40 位 SHA>` 精确验证该提交。水位只沿 `baseRef` 前进：目标早于当前水位、不在链上，或更新的提交已有失败记录时，仍得出结论并落运行记录，但平台槽位（水位与 `latestRunId`）保持不变。旧水位因历史改写而脱离 `baseRef` 时允许重建。
- **部署候选模式**：部署附带 `--deployment-candidate-checkout <绝对路径>`；候选自带的列车与触发器脚本须同时支持该参数和 `--expected-base-commit`，否则部署自行验证。候选不能推进水位、独立安装的依赖与主仓不一致，或主仓原生依赖无法在部署所用的 Node 中加载时，列车立即返回 `not_eligible`，不跑任何阶段。
- **宿主工具预检**：目标源码含对应测试时要求 Python 3.11+、tmux 与可启动的 Playwright Chromium（`npx --prefix web-ui playwright install chromium`）。缺失返回 `environment_blocked`（退出码 3），不写运行记录、收据或水位，自动触发器写环境告警。安装后重新触发即可。列车还会比对主仓（根与 `web-ui`）已装依赖与目标提交的锁文件，不一致时同样返回 `environment_blocked`，列出包名和补装命令。验证依赖不同的历史提交时也会停下，因为列车只用主仓的依赖。部署遇到这种情况改为自行执行。该比对只看 npm 的安装元数据和包目录是否存在；git 依赖换了提交但版本号不变时，直接 `npm install` 可能只更新元数据、不换包内容，比对也就认不出，补装步骤见 `AGENTS.md`「主仓 `node_modules` 不随快进更新」。部署改为自行执行全量前也做 Python 与 tmux 检查；只缺 Chromium 时部署改为自行执行，不因此停下。
- **历史已上线版本和一次性紧急授权的上线后补验（`fast_then_background`）**：后台 worker 先查收据，再同步运行列车；列车被占用时最多等 30 分钟。失败由列车归因，并以 `train:trigger -- --dispatch-recorded-failure-only` 派修；该模式只处理 `baseRef` 当前提交上已记录的失败，绝不启动新列车；部署另传 `--expected-base-commit`，main 已前进时不派修。已有的失败收据由列车签发时（收据的 `producerKind` 与 `producerRunId`），部署等那趟列车归因结束再确认处理方；该提交从未归因时重跑列车补上；由前序部署或手动检查得出的失败仍交给部署会话。原部署会话只收到一条注明处理方的通知；根测试通过但列车其他阶段失败时也会通知。
- **普通发布强制上线前全验（`full_before_publication`）**：缺根测试结论时先以 `--no-triage` 运行列车，随后的源码验证直接采用收据。真实失败照常阻断发布并由部署会话修复；列车被占用时最多等待 30 分钟，超时暂停发布。
- **结论以收据为准**：列车跑完但没有根测试收据时（例如停在更早阶段），仍执行部署自己的全量。
- **停止语义**：执行监督器按血缘管理全部后代，所以 Stop 或被新部署取代时，由本次部署启动的列车一起终止；别人启动的列车不受影响。测试阶段被终止不留运行记录；失败公布后、归因途中被终止时，归因状态改记为 `skipped`。
- **补归因**：同一提交跑红但归因状态为 `skipped`（`--no-triage` 或归因被终止）时，下次 `train:trigger` 会重跑一次并补上归因，已通过的阶段复用收据，不会直接升级给用户。
- **观察**：`deployment analyze` 的 `operationalProgress.fullValidation` 给出列车运行 ID、结论、派修、改由部署自行执行的原因，以及结果通知的投递状态。
- **损坏收据**：同一提交存在无法核验的共享收据时，部署对该项重新验证，不复用别处更早的绿灯。

实现见 `src/deployment/local-redeployment-mainline-train-validation.ts`。资格判断放在候选自带的列车 CLI 中：部署侧只启动进程并解析结果，不直接读取列车的状态存储。

## 9. 按验证责任和实测成本维护测试

优先处理主线与任务工作树共同承担的成本。先记录用例要发现的故障、断言与必需的真实边界，再按这些信息审查重复。保留能复现该故障的最小层级，移除断言前用历史缺陷或受控故障验证等价性。用例持续通过、文件慢或行覆盖重叠都不足以证明冗余。遵循[工程实践索引](engineering-practices/README.md)对参考、采用和实测结果的区分。

| 层级 | 需要保留的验证 | 降本手段 |
| --- | --- | --- |
| 逻辑 | 全组合和错误分支 | Node 环境、固定输入、可控时钟 |
| 组件和契约 | 数据库事务、协议和恢复策略 | 只替换无关外部边界，等待明确事件 |
| 端到端 | 真实 CLI 解析与退出、配对、重启、打包 | 仅把场景准备换成同一运行时的直接调用 |
| 资源回归 | 进程树 CPU、RSS 和真实时间预算 | 保留原采样窗口、独占与两档判据 |

交接矩阵保留 60 种组合的真实协调器和工作区事务，12 种代表组合及另外 6 个冷恢复用例使用真实 Git。其他组合只提供确定的只读元数据，意外查询应暴露。双实例测试只精简准备配对，保留真实网络、页面 nonce 和专门验证 CLI 的场景。每次 Git 校验合并三个配置查询，保留每次操作后的检查和独立隔离目录。重部署复用编译字节，仍为每例创建独立可写实例。逻辑计时可推进测试时钟，真实进程资源断言仍须观察完整窗口。

### 只读性能报告

执行 `npm run --silent train:profile -- 30` 读取最近 30 趟记录，输出 JSON，不发车、不补测、不改水位。把数字换成需要的记录数。阶段明细在同仓列车状态目录的 `performance/<runId>.json`，和严格校验的 runs、验证收据分开。旧记录和缺测项保留 null，统计的 n 为有值样本数。整趟墙钟从发车至阶段结论，含排队，归因另列。分段执行可对照闸门持槽时间，勿将并行文件耗时相加推算总耗时。历史收据命中、同树同环境的重复候选和失败分开看，复合证明不冒充单树直通。

macOS 列车使用 Bash 内建 time 的 user + sys 统计阶段命令及已回收子进程的 CPU 秒，包含未被快照采到的短命 Git/CLI。计时组长在前台命令退出前保留终止信号处理能力，便于超时升级回收。每两秒按父链汇总同一快照的 RSS，包含计时包装进程，峰值可能漏过瞬时峰值，也可能重复计算共享页。约每分钟对 RSS 最大的进程另采一次物理内存占用字节数。采到的不同子进程数只是下界。快速阶段漏采会单列，整趟 RSS 仅汇总已有的峰值。未纳入发车前准备、外部常驻服务或失败归因进程。CI 的 time -lp 单列步骤 CPU 秒与单进程最大 RSS，不与本机进程树峰值混算。Vitest 记录环境、准备、setup、模块收集及含钩子的执行耗时，各文件保留最慢的五个至少 250 ms 的用例。不要将钩子间隙直接认作夹具耗时。

比较前后固定机器、依赖、并发预算和套件范围。分别观察六阶段完整通过、带复用、失败与复验。用例失败统计按有报告的实际执行次数计算，隔离复现计数仅到文件粒度，排除基础设施错误。重试的每次开销计入实际消耗，含重试及浏览器半复用的趟次排除在完整通过基线外，缺少分层证据的旧记录另列数量。优先减少 CPU 秒和占槽时间，不提高 worker 上限。通过至少 10 个同口径自然发车样本复核中位数和 P90，失败率按最近 30 趟跟踪，另看任务卡排队 P90 和残留进程。全量耗时 32 分钟、CPU 降低 15%、峰值不增是首轮目标。25 分钟和 CPU 降低 30% 是中期目标。不同机器和套件的分位数不能直接用来判断达标。

增量集成验证使用相同环境下上轮账本中的文件耗时，将长文件优先放入累计时长较短的批次。无历史仍按文件名分批，保留容量限制、失败优先、每批独立 canary 与释放资源槽。主线仍按三个完整项目运行，第一段验证策略，候选及依赖不变且入口匹配才在后两段复用策略检查。常规构建保留 Web 类型检查，列车有同一候选的有效类型检查证据才可使用专用打包入口。

### 如何排查反复失败的测试

运行 `npm run --silent train:profile -- 30`，查看 JSON 的 `stability`。窗口取最近 30 条运行记录，包含手动发车和复验。稳定性统计只纳入有效的 passed、failed 记录。前段已有确证失败、后段中断或跨阶段环境漂移时，保留原失败结论和成本，整趟排除出稳定性统计（见 `results[].includedInStability`）。旧记录缺少中断标记时只能按原结论统计。按平台、测试依赖指纹和仓库相对路径分组（web 包含根与 Web 依赖，旧记录 legacy-root 仅含根指纹，无法辨别历史 Web 依赖变化），列出窗口内失败过的文件，按失败候选树数、失败趟数降序排列。排名用于排查，无法据此认定产品回归或并行污染。

- 先看 `failedCandidates` 与 `failed`。同一棵树复验多次只算一个候选。文件在同一趟有任一次失败就计一次失败。旧记录即使只有失败路径也会保留。文件失败率用有实跑明细的 `measuredFailures / measured` 计算，单纯复用、跳过和缺测不计入分母，无分母时为 null。
- 看 `revisions` 按 Git blob 对比测试文件改动前后，`latestObserved` 标记最后一次观察到的版本。仅使用本地对象，无法解析的版本归到 null。相同测试内容仍可能对应不同产品代码。用 `lastFailedRun` 与 `lastFailedCommit` 复核现场。
- `cases` 只追踪窗口内有失败记录的用例，按完整名称和同名序号生成的 ID 关联。改名后分开，统计每次有证据的实际执行，排除依赖漂移的无效尝试。旧版重试无法区分尝试时整段排除，原成本报告仍保留全部消耗。`latestFailure` 可包含用例耗时、用例超时预算及错误分类。Hook 超时独立于用例预算。套件初始化等失败计入文件实跑，错误类别见 `latestSuiteFailure`。缺少用例归属的文件失败计入 `failuresWithoutCase`。不从耗时推断超时。
- `isolation` 统计文件隔离复跑。0/2 表示未复现，1/2 表示间歇失败，2/2 表示两次都失败。基础设施异常与缺失证据单列。先检查就绪事件、时钟、临时目录、环境变量与清理，再对同一候选做并行和单文件对照。确认共享资源争用且无法隔离时才迁入已有串行必跑组。诊断不改变门禁或归因。

每批治理后对照 30 趟同环境自然发车，按 `results[].detectedUnderLaunchd` 筛选，记录疑似抖动失败占比与样本数，目标低于 10%。同口径六阶段完整通过的墙钟中位数增幅目标不超过 5%，任一侧不足 10 个有效样本时继续观察。手动复验、环境变化、缺少证据的记录单列。
