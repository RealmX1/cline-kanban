# 多任务测试资源并发闸门、分层提速与基线集中测试列车设计

本文件记录多任务并行开发在测试阶段的阻塞根因、Phase 1 立即止血机制（资源并发闸门、隔离增量 `tsc`、`runtime-integration` 并行拆档、`npm run check:task` / `test:affected`、RVF 瘦身与 `base-branch-sync` 5 维适用性决策点），以及 Phase 2 基线集中测试列车（Mainline Test Train）与 Monitor AI 的长期契约。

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
  - 比对 `test/mainline-test-train-policy.json` 输出 `highBlastRadiusMatches` 与 `platformSpecificMatches`。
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
   - 候选脏、存在 opt-in 开关、隔离失败或依赖及测试清单不等价时，仍在原树执行检查并输出拒签原因。只有默认套件通过验证才能按整树和环境指纹供列车复用。主线红灯期间的交回前检查要求保持不变。
3. **单飞基线集中测试列车与分平台水位（`src/mainline-test-train/`、`scripts/run-mainline-test-train.ts`）**：
   - 入口：`npm run train:run` / `npm run train:status` / `npm run train:triage`（独立 producer，可直接运行或交由通用 `task command-execution` 托管，不在 Kanban 运行时内置调度器）；
   - 进程级单飞锁防同仓同平台并发起多趟列车；在独立只读 detached worktree（`~/.cline/kanban-test-ephemeral/mainline-test-train/<repoKey>/worktrees/<platformKey>`）合批验证 `main`，不污染主工作区及任何任务 worktree；
   - 按 `platformKey` 独立落盘水位槽位文件（`watermarks-<baseRef>/<platformKey>.json`，防跨平台 RMW 覆盖，仅全部必跑阶段通过时推进 `last_green_<platform>_sha`，失败绝不推进），同提交再次运行 0 秒返回 `already_green`；失败时在释放单飞锁前完成排抖与归因，防并发列车改写隔离 worktree；列车跑根全量走 `heavy-test(1)` 期间，并行任务卡的 `web:test` 与 `check:task` 继续在 `medium-test(1)` / `light-test(3)` 顺畅执行。
4. **Monitor AI 2/2 排抖、多源归因、选项 A 自动处置调度与冷却补派（`src/mainline-test-train/mainline-failure-triage-and-attribution.ts`、`src/mainline-test-train/mainline-train-alert-remediation-dispatcher.ts`、`.codex/skills/cline-kanban-mainline-test-monitor/SKILL.md`）**：
   - 隔离复跑失败文件 2 次：`0/2` 判定疑似抖动/跨文件污染（若位于 `runtime-integration-parallel` 给出迁入 `test/runtime-integration-serial-files.ts` 建议，禁止错怪无辜提交）、`1/2` 判定偶发抖动、`2/2` 进入隔离 worktree `git bisect` 二分定位 `firstBadCommitSha`；
   - 责任归因按「跨机 `Kanban-Origin-*` commit trailer → 本机 `task-commit-integration-provenance.json`（先精确 SHA 再 `stablePatchId`）→ 本机本工作区任务写下的部署影响声明（git notes）→ `commit_only`」依次解析；首坏提交带入的全部声明写进归因报告旁的 `<runId>.deploy-impact.json` 与修复任务，认定条件见 `docs/cross-device-git-sync.md`；
   - **选项 A 处置路由与外部自动调度**：严格保持外部 local producer 边界（所有写动作仅经 Kanban CLI 调用，不侵入运行时核心、不直写 `~/.cline/kanban/` JSON；派生 CLI 子进程前自动剥离 `KANBAN_TASK_*` 与各 Harness 会话身份环境变量防污染只追加关系账本），CLI 路径按 `KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH` → 主仓库 `dist/cli.js`（配已验证 Node 22）→ `PATH` 中 `kanban` 依次解析，不可用时 fail-closed 记录 `failed`：
     - `dispatch_back_to_active_task`：本机活跃非 `Stop` 原卡的深层业务回归，先经只读资格预检实时核验权威 `Stop`/跨机围栏/列状态/搁置态，再经 `kanban task message --source cli --deliver-when-agent-idle --max-wait-for-agent-idle-ms 3600000 --idempotency-key <key>` 幂等回派；严格区分已确认送达（`delivered_*`）、排队待确认（`accepted_pending_submit_confirmation`，按冷却期幂等对账直至终态收敛）与拒绝/失败（`delivery_failed` 或缺失状态 fail-closed）；
     - `auto_fix_in_isolated_worktree`：浅层确定性故障或原卡已 `Done`/迁出/无活跃卡，先经只读 `kanban task list --include-moved-out` 按失败快照指纹去重（含已迁出对端实例的未结案卡，命中直接返回 `reused_existing` 绝不重复建卡；若上次建卡/启动半途失败滞留在 `backlog`/`in_progress` 且从未成功启动则仅补调 `task start`），未命中时按 `task create --preview` 取 `resolvedSettingsFingerprint` → `task create --expect-resolved-settings-fingerprint` 幂等创建 1 张 Monitor 修复卡，并按策略 `autoStartMonitorFixTask` 决定是否随即调用 `task start` 唤醒；
     - `escalate_to_user`：显式 `Stop` 卡、搁置/非活跃列卡、跨机远端深层回归、跨文件污染/抖动或状态不可读时，不自动建卡或派修，落盘清晰 `escalated` 升级回执防静默丢失与风暴。
5. **多机 / 多 Kanban 实例边界**：每台物理机各自运行本地并发闸门与本机列车；跨机合入通过 `Kanban-Origin-*` trailer 保留来源 `instanceId / workspaceId / taskId`，异构 OS 平台路径由 `platformSpecificPathGlobs` 路由到对应平台验证或 CI 兜底。

## 4. Phase 2.1：契约快门分层、确定性验证规划器与单飞防抖 Producer 闭环

针对多任务并行 `base-branch-sync` 普遍落入 `inline_full_before_handback`、纯后端契约改动陪跑 `web:test:full`、以及无常驻 Producer 导致列车空转的问题，Phase 2.1 补齐以下能力：

1. **策略精准分层（`test/mainline-test-train-policy.json`）**：
   - 将日常高频的 `src/core/api-contract.ts`、`src/core/*-contract.ts`、`src/trpc/app-router.ts` 从强制全量的 `highBlastRadiusPathGlobs` 迁至 `contractFastGatePathGlobs`，配套 `contractFastGateRequiredTests`（入站过程守卫 + CLI 写动词守卫，<15s），使交回前强制全量命中率由 ~55% 降至 ~17.5%。
   - **契约枢纽 BFS 屏障同步（已闭环）**：`scripts/run-affected-checks.ts` 的 `isHighBlastRadiusHub` 已同步读取策略的 `contractFastGatePathGlobs`（且不污染强制全量的 `highBlastRadiusMatches`），为直接导入数 `<60` 的 `src/core/*-contract.ts` 等契约文件恢复 Priority 1 BFS 枢纽屏障。
2. **确定性验证规划器（`npm run sync:plan-validation` / `npm run sync:tier1-contract-gate`）**：
   - 实现位于 `src/mainline-test-train/base-branch-sync-validation-planner.ts`、`scripts/plan-base-branch-sync-validation.ts` 与 `scripts/run-sync-tier1-with-contract-guards.ts`。
   - 须在 `base-branch-sync` **完成吸收与 WIP 边界验证之后（锁外）**调用，输出带 `candidateBinding`（`baseRef`、`fixedBaseCommitSha`、`candidateHeadSha`、`candidateTreeOid`、`policySha256`、`worktreeDirty`）的 `validation-plan.json`；命中 `contract_fast_gate` 且有未覆盖契约护栏单测时通过 `sync:tier1-contract-gate` 原子串联 `check:task --base <fixedBaseCommitSha>` 与护栏单测，防止通用授权模板跳过护栏。
   - 维度 1 对 Producer 运转采用严格 fail-closed：仅当已加载且目标仓库与 `baseRef` 精确匹配的 `launchd` 代理或调用方显式传 `--allow-bootstrap-trigger` 承诺落地后触发时，才允许 `defer_heavy_to_train`。
   - 独立拆分 `webTypecheckAffected` 与 `webRuntimeAffected`（基于 `web-ui/vitest.config.ts` 真实运行时值引用别名与相对导入，严格排除纯类型 `@runtime-trpc`），消除纯后端契约卡陪跑 `web:test:full` 与 `check:task` 后重复 `web:typecheck`。
   - 如实报告 `checkTaskEntersHeavyTestPool` 及命中的 `RUNTIME_INTEGRATION_SERIAL_FILES`；落入 `inline_full_before_handback` 时默认优先推荐带稳定 `--ledger` 的 `npm run check:full:incremental`（纯后端附 `--skip-web`），与 `base-branch-sync` 漂移 Fail-Fast 配合消除快路径活锁。
3. **原生运行时 ABI 实探护栏（`src/mainline-test-train/native-runtime-abi-guard.ts`）**：
   - `sync:plan-validation`、`train:run`、`train:triage`、`train:trigger` 启动前统一校验 `engines.node >= 22` 并通过 `new Database(":memory:")` 实探 `better-sqlite3`（不硬编码 ABI 127），错配即以退出码 `2` fail-closed 并提示本机可用 Node 22 路径；`train:status` 只读不阻断并输出 `runtimeCompatibility` 与跨平台水位提示。
4. **单飞防抖基线测试列车触发器与 `launchd` 运维（`npm run train:trigger` / `npm run train:launchd`）**：
   - `src/mainline-test-train/run-mainline-test-train-with-auto-triage.ts` 抽离共享执行入口，供 CLI 与防抖触发器共用（完整保留 `onFailureInsideLock` 2/2 排抖、provenance 与 fail-closed Stop 核验）。
   - `src/mainline-test-train/mainline-test-train-debounced-trigger.ts` 复用 `acquireSqliteKernelLock`（`.lock.sqlite` OS 内核锁 + 只读 `.owner.json` 侧车）、入口 `<50ms` 含 `environmentKeySha256` 的 `already_green` 短路、90s 静默 / 300s 封顶防抖、`already_running` 有界退避跟进、`requestGeneration` + 释锁后双重复检防关闭窗口 TOCTOU、以及按 `<baseRefHash>-<platformKey>` 隔离的 `latest-alert` 持久化（含向下兼容的可选 `remediationDispatch` 派单回执）。列车失败写入 `open` 告警并在释锁后以独立 `alert-dispatch` 单飞锁执行一次选项 A 幂等自动处置并将回执原子写回 `latest-alert`（失败不影响列车状态落盘）；后续 `launchd` 巡检命中 `already_failed_recorded` 时，对已终态（`dispatched`/`reused_existing`/`escalated`/`skipped_disabled`）告警零锁 `<50ms` 短路，仅对上次 `failed`（如 Kanban 运行时临时离线）且满足 `attemptCount < maxRetryAttempts` 并超过 `retryCooldownMinutes` 冷却期的告警执行一次轻量补派（不重跑昂贵列车），由 `test/mainline-test-train-policy.json` 的 `alertRemediationDispatch` 统一控制；`npm run train:status` 同步输出只读 `latestAlert` 字段便于运维秒级观测。
   - `scripts/install-mainline-test-train-launchd.ts` 提供 `render | install | uninstall | status`，生成含 `--import tsx`、`WorkingDirectory`、Node 22 优先且保留 `/opt/homebrew/bin` 的 `PATH`、`WatchPaths`（含 `packed-refs`）与默认 `StartInterval=300`（每 5 分钟轻量巡检捕获空闲窗，可经策略 `idleDispatchPolicy.launchdStartIntervalSeconds` 或 `--start-interval` 覆盖）的 LaunchAgent plist。

## 5. Phase 2.2：系统空闲、活跃任务与距上次发车新增量三元准入调度

为避免在多任务高负载期强行发车引发超时假红与资源抢占，同时在系统明显空闲时主动刷新绿灯水位并抑制纯文档或极微小改动无谓发车，防抖触发链路统一接入三元准入评估（`src/mainline-test-train/mainline-test-train-dispatch-gate.ts`）：

1. **策略契约（`test/mainline-test-train-policy.json` -> `idleDispatchPolicy`）**：
   - 可选嵌套配置块（缺省或损坏时 fail-closed 回落安全默认并保持闲时门控开启，100% 兼容旧策略文件）。
   - 12 核默认基线：`maxRunningTasks = 2`、`maxNormalizedLoad1m = 0.35`、`maxNormalizedLoad5m = 0.40`、`minCpuIdlePercent = 65`（1.5s 原生 `os.cpus()` 双点采样）、`requireHostTestGateIdle = true`；微增量抑制：`skipDocsOnlyDelta = true`，未触及 `highBlastRadiusPathGlobs` / `contractFastGatePathGlobs` / `platformSpecificPathGlobs` 且同时满足 `firstParentCommitCount < 2 && codeChangedFileCount < 3 && codeChangedLines < 40` 时暂不发车；紧急代码积压保底：`urgentBacklogMinCommits = 8` 或距上次绿灯超 `maxStaleTrainAgeHours`（24h）且 `normalizedLoad1m <= 0.85` 且测试闸门空闲（纯文档改动不触发保底）。
2. **零写盘只读探针与短路次序**：
   - **先算新增量**：优先以当前平台绿灯水位 `watermark.lastGreenCommitSha` 为基准（确保多轮微改动累积终将达标发车），无水位回退 `latestRun.targetCommitSha` 并标记首次冷启动；rebase/reset 导致祖先断裂或同 SHA 环境漂移保守放行；微增量与纯文档改动直接返回 `deferred_minimal_delta`，跳过 1.5s CPU 采样，且不推进 `lastConsumedGeneration`、不写 `latest-alert`、不进 90s 等待。
   - **再统计全项目真实活跃代理会话**：只读遍历 `~/.cline/kanban/workspaces/index.json`（缺失=0，损坏 fail-closed 返回 `deferred_running_tasks_unavailable`），经 `readRegisteredWorkspaceBoardAndSessionsReadOnly`（零锁零写盘且识别未投影快照日志）与 `resolveSessionFacets` 统计 `turnOwner === "agent" && liveness === "live"`，排除 `trash` 结案卡、详情/首页用户终端与已退出/僵尸/复用 PID 残留，计入活跃主/侧/主页代理会话。
   - **最后核验宿主空闲度与四池测试闸门**：`inspectHostTestResourceGateActivity` 零 `.gate-mutex` 扫描四池活槽与活排队并剔除僵尸记录；放行模式区分 `idle_opportunistic`、`backlog_override` 与人工逃生口 `manual_bypass`（`npm run train:trigger -- --ignore-idle-gate`）。防抖等待结束后进入执行前会再次复核准入，防等待期间宿主转忙。
3. **可观测性**：
   - `npm run train:status` 增补只读 `dispatchReadiness` 字段，`npm run train:trigger -- --dry-run` 完整输出活跃任务数、宿主 load/CPU 空闲率、测试闸门状态、距上次发车增量与实时准入判定。

## 6. 生产包真实浏览器验收与共享回执契约（Task 22928）

为阻止仅在真实生产构建挂载阶段触发的界面崩溃（如 `bfc8e769a` 的 React #185）穿透源码单测与 HTTP 200 冒烟，引入独立编排入口 `npm run verify:packaged-browser`（`src/deployment/packaged-browser-acceptance-runner.ts`、`scripts/run-packaged-browser-acceptance.ts`）与路径无关的纯数据契约 `PackagedBrowserAcceptanceReceipt v1`（`src/core/packaged-browser-acceptance-receipt-contract.ts`）：

1. **双层互补覆盖（10–15s）**：
   - **Layer A（模拟网络生产包 E2E）**：经轻量静态 SPA 服务（`web-ui/scripts/serve-packaged-web-ui.mjs`）托管真实 `dist/web-ui`，复用强化后的 `web-ui/tests/initial-board-snapshot-recovery.spec.ts`（含错误边界锚点/旧文案检测、`pageerror`/致命 `console.error` 拦截、正常费用摘要 JSON 响应与 `reload()` 后 `state_delta_v2` 实时增量校验）。纯前端资产行为，按 `webUiRuntimeAssetsSha256`（排除 `*.map`）+ 源码树 + 用例指纹跨平台/跨 Node 复用。
   - **Layer B（单条隔离真实服务浏览器冒烟）**：以白名单全量隔离环境（含 `KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS=1` 阻断空 `HOME` 回退读 macOS Keychain、独立配额与全部 Agent 凭据目录）和独立动态端口启动真实 `dist/cli.js`，在临时空 git 仓库夹具上端到端验证首屏挂载、无刷新真实 WS 增量更新及 `page.reload()` 刷新后再次实时更新（`web-ui/tests/packaged-runtime-live-smoke.spec.ts`）。同平台同 Node ABI 且 `distributionSha256` / `cliEntrypointSha256` 一致时 0 秒复用。
2. **一处验证、多方复用、绝不虚报**：
   - 普通任务卡 `check:task` 不跑生产包构建与浏览器验收。
   - **GitHub Actions（`.github/workflows/test.yml`）**：Ubuntu 与 macOS 双矩阵在 `npm run build` 后缓存并安装 Chromium 执行一次，上传结构化回执 artifact。
   - **主线测试列车（`train:run`）**：在既有 5 阶段源码测试全绿后运行第 6 阶段 `packaged-browser-acceptance`，使用 `KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY` 与 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY` 在工作树外隔离构建生产包（绝不污染工作树或触发 `root-tests` 的无 `dist/cli.js` 禁令），验收完毕立即清理临时构建目录，通过后才推进平台水位并写入 `receiptPaths["packaged-browser-acceptance"]`。
   - **缺浏览器或沙箱阻断 fail-closed**：返回结构化 `environment_blocked` 与原因码（`sandbox_blocked` / `playwright_package_missing` / `browser_binary_missing` / `browser_launch_unsupported`）并以非零码退出，绝不把跳过记为通过；同键存在更新的 `failed` 回执时阻断复用旧 `passed`。
   - 本机回执池位于 `~/.cline/kanban-test-ephemeral/packaged-browser-acceptance-receipts/<webUiRuntimeAssetsSha256>/<receiptId>.json`（`KANBAN_PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR` 可覆盖），契约预留 `machineId` 与 `issuerAttestation` 槽位供异机列车（4f4f3）与多机发布（dd5b7）直接复用。

## 7. 红灯恢复优先级、四维健康视图与增量账本精确失活（73fbe Phase 0–2）

1. **严格向后兼容与损坏 fail-closed**
   - 冻结全部既有 v1 `z.strictObject` 状态文件（`runs/*.json`、`watermarks-*/*.json`、`trigger-state-*.json`、`latest-alert-*.json`），确保并行存量任务工作树零破坏兼容；
   - 扩展可观测性与复验预算全部写入独立 sidecar：`runs/<runId>.telemetry.json`（记录 `triageStatus`、失败发布/归因起止时间、launchd `ProcessType`/`LowPriorityIO`/`Nice`/plist sha256 与宿主闸门等待摘要）与 `reverify-budget-<baseRefHash>-<platformKey>.json`；
   - `readPlatformMainlineTrainStateDetailed` 区分 `missing` 与 `corrupted`（含 `latestRunId` 悬挂引用），规划器遇损坏一律 fail-closed 返回 `dim1:state_corrupted` 并回落内联全量，绝不滑入冷启动。
2. **失败立即发布、四维纯函数健康视图与单飞复验解锁**
   - 列车阶段一失败立即写入平台槽位 `latestRunId` 并在 telemetry sidecar 标记 `triageStatus=pending`，不再等待 37–85 分钟锁内归因结束才对外暴露红灯；
   - `deriveMainlineHealthAssessment` 作为规划器、发车器与 `train:status` 共用的单一纯函数四维派生器（最新失败事实、确定性回归范围、严格 `0/2` 完整性校验、以及直接由 Git `rev-list --first-parent <lastGreen>..HEAD` 派生的待验提交债务，拆出 `lastGreenAgeHours` / `redDurationHours` / `sinceFixLandedHours`）；
   - 强修复信号（失败测试文件及其 AST 正向被测源码闭包、测试/环境基建或 launchd plist 变更、显式 `reverify-for-run:` trailer）与经严格校验的同树 `0/2` 单次受限复验（冷却 + Write-Ahead 预算状态机 `eligible→reserved→started→passed|failed|interrupted`）均受控透传 `train_recovery` 优先级至 `heavy-test` 与 `medium-test`（与 `high` 合并计入防饿死计数，序为 `high > train_recovery > normal`）；
   - `c04e3` 闲时门槛默认完整保留；`redRecoveryPolicy.allowBusyRecoveryOverride` 为显式独立的默认关闭开关。
3. **单一显式非导入依赖映射、安全子批次与红灯影子评估**
   - `src/validation-cache/non-import-root-test-dependencies.ts` 统一维护非 TS 资产的根测试消费者（修复 `AGENTS.md` / `docs/agent-guidance/**` 旧 `.md` 漏测，映射 `.agents/.claude/.codex` 已登记路径，并对 `web-ui/src/**` 与 `web-ui/vite.config.ts` 执行 ~25 个浏览器集成子集精确失活以保留 ~800+ 纯后端根测试结转；`web-ui/package*.json`、`biome.json`、`serial-files.ts`、`affected-integration-test-mapping.ts` 保持 L1 全局失活）；
   - `scripts/run-incremental-full-check.ts` 对 `runtime-integration-serial`（10 文件/批）与大批次 `runtime-integration-parallel`（24 文件/批）切分确定性子批次，显式锁死 `heavy-test` + `normal` 优先级并执行完整结构化 mutation canary 校验；`SIGTERM` 中止保留已完成子批次且不污染 `priorityFailedFiles`；历史轮次自动归档至 `.archive.jsonl`；
   - 规划器在 `dim1=train_red` 时使用截断前的未截断安全影响集合输出只读 `redPeriodShadowAssessment`（影子模式，不改变真实放行路由）。
   - 宿主闸门在 `<gateRootDirectory>/telemetry/wait-events.jsonl` 持久化结构化排队与持槽时长（零新增 `KANBAN_*` 环境变量，不破坏共享收据复用）。

## 8. 部署候选交由列车验证

main 上的全量测试只由列车执行一次，本地部署按共享收据消费结论。部署自己的全量保留为兜底。

- **指定提交**：`train:run -- --target-commit <40 位 SHA>` 精确验证该提交。水位只沿 `baseRef` 前进：目标早于当前水位、不在链上，或更新的提交已有失败记录时，仍得出结论并落运行记录，但平台槽位（水位与 `latestRunId`）保持不变。旧水位因历史改写而脱离 `baseRef` 时允许重建。
- **部署候选模式**：部署附带 `--deployment-candidate-checkout <绝对路径>`；候选自带的列车与触发器脚本须同时支持该参数和 `--expected-base-commit`，否则部署自行验证。候选不能推进水位、独立安装的依赖与主仓不一致，或主仓原生依赖无法在部署所用的 Node 中加载时，列车立即返回 `not_eligible`，不跑任何阶段。
- **宿主工具预检**：目标源码含对应测试时要求 Python 3.11+、tmux 与可启动的 Playwright Chromium（`npx --prefix web-ui playwright install chromium`）。缺失返回 `environment_blocked`（退出码 3），不写运行记录、收据、水位或告警。安装后重新触发即可。部署改为自行执行全量前也做 Python 与 tmux 检查；只缺 Chromium 时部署改为自行执行，不因此停下。
- **上线后（`fast_then_background`）**：后台 worker 先查收据，再同步运行列车；列车被占用时最多等 30 分钟。失败由列车归因，并以 `train:trigger -- --dispatch-recorded-failure-only` 派修；该模式只处理 `baseRef` 当前提交上已记录的失败，绝不启动新列车；部署另传 `--expected-base-commit`，main 已前进时不派修。已有的失败收据由列车签发时（收据的 `producerKind` 与 `producerRunId`），部署等那趟列车归因结束再确认处理方；该提交从未归因时重跑列车补上；由前序部署或手动检查得出的失败仍交给部署会话。原部署会话只收到一条注明处理方的通知；根测试通过但列车其他阶段失败时也会通知。
- **上线前（`full_before_publication`）**：缺根测试结论时先以 `--no-triage` 运行列车，随后的源码验证直接采用收据。真实失败照常阻断发布并由部署会话修复；列车被占用时立即改由部署自行验证，恢复执行后沿用该决定。
- **结论以收据为准**：列车跑完但没有根测试收据时（例如停在更早阶段），仍执行部署自己的全量。
- **停止语义**：执行监督器按血缘管理全部后代，所以 Stop 或被新部署取代时，由本次部署启动的列车一起终止；别人启动的列车不受影响。测试阶段被终止不留运行记录；失败公布后、归因途中被终止时，归因状态改记为 `skipped`。
- **补归因**：同一提交跑红但归因状态为 `skipped`（`--no-triage` 或归因被终止）时，下次 `train:trigger` 会重跑一次并补上归因，已通过的阶段复用收据，不会直接升级给用户。
- **观察**：`deployment analyze` 的 `operationalProgress.fullValidation` 给出列车运行 ID、结论、派修、改由部署自行执行的原因，以及结果通知的投递状态。
- **损坏收据**：同一提交存在无法核验的共享收据时，部署对该项重新验证，不复用别处更早的绿灯。

实现见 `src/deployment/local-redeployment-mainline-train-validation.ts`。资格判断放在候选自带的列车 CLI 中：部署侧只启动进程并解析结果，不直接读取列车的状态存储。
