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
- **关键保护**：FIFO 票据排队、死 PID + 进程启动时间签名自动回收、排队超 2 秒向 `stderr` 打印持有者状态、隔离测试子进程自动注入 `KANBAN_TEST_RESOURCE_GATE=off` 防自锁、支持 `KANBAN_TEST_LOW_PRIORITY=1` 降低后台测试优先级。
- **隔离增量 `tsc` 缓存**：`scripts/run-resource-gated-command.ts` 为 `typecheck` / `web:typecheck` 自动附加 `--incremental --tsBuildInfoFile ~/.cline/kanban-test-ephemeral/tsc-cache/<worktreeSha1>/<project>.tsbuildinfo`（位于工作树外，不触发 mutation canary）。

### 2.2 `runtime-integration` 并行/串行拆档与向下兼容

- `vitest.config.ts` 将原 `runtime-integration` 拆分为：
  - `runtime-integration-parallel`：独立 temp dir + 随机端口的隔离集成测试，`fileParallelism: true`，独占 `heavy-test` 且核数 ≥ 6 时 `maxWorkers: 3`（否则 `2`）；
  - `runtime-integration-serial`：由 `test/runtime-integration-serial-files.ts` 显式列出（tmux、真实 PTY host、Playwright 浏览器、打包态运行时、canary 与墙钟/RSS 绊线），保持 `fileParallelism: false, maxWorkers: 1`；
  - `precommit-safe`：独占 `heavy-test` 且核数 ≥ 8 时 `maxWorkers: 4`（否则 `2`）。
- **100% 向下兼容**：`run-test-projects-with-invoking-repository-mutation-canary.ts` 自动把旧参数 `--project runtime-integration` 展开为 `--project runtime-integration-parallel --project runtime-integration-serial`，所有既有脚本、CI 与单文件命令无需修改。

### 2.3 受影响检查（Tier 1：`npm run check:task` / `npm run test:affected`）

- 实现位于 `scripts/run-affected-checks.ts` 与 `test/affected-integration-test-mapping.ts`：
  - 基于 `git merge-base` + 未提交/未跟踪文件计算变更集；
  - 读取 `web-ui/tsconfig.json` 的 `@runtime-*` 映射表推导前端影响面：纯后端改动自动跳过 `web:typecheck` 与 `web:test`；
  - 根项目先以 TypeScript AST 运行时反向依赖图（过滤 `import type`/`export type`，并识别 `vitest.config.ts` 全局 `setupFiles` 触发项与已删测试路径）估算 `precommit-safe` 扇出：未超预算（默认 60 文件，支持 `test/mainline-test-train-policy.json` `tier1MaxAffectedPrecommitFiles`、`KANBAN_CHECK_TASK_MAX_PRECOMMIT_FILES` 或 `--max-precommit-files`，`0` 表示不设上限）时走 `vitest related --project precommit-safe`；命中高扇出或全局 `setupFiles` 超预算时，按「直接改动实存测试（永不截断）→ 非枢纽聚焦依赖（阻断未改动高扇出枢纽穿透）→ 枢纽直接单测 → 其余传递依赖」收敛至预算上限并在汇总中明示溢出数；同时运行领域映射的集成测试子集（默认上限 20 文件，不含串行文件时走 `light-test`/`medium-test`）；`web:test related` 保持精确关联执行（jsdom 全量仅 ~50s 且已隔离于 `medium-test`，Phase 2 `fa3ea` 进一步通过 `web-ui` 子树 OID 收据复用提速）；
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

- 本仓在 `test/mainline-test-train-policy.json` 声明机器可读策略（Phase 1 阶段 `"enabled": false`，待 Phase 2 列车上线后切换为 `"enabled": true`）；
- 全局 `base-branch-sync` skill 在 `references/mainline-test-train-applicability-decision.md` 定义 5 维适用情形决策矩阵（基础设施与授权前提、改动影响面与隔离度、并发吞吐与成本收益、可归因性与耦合风险、分支拓扑与平台覆盖匹配度），供 Agent 在锁外构造 `--validation-plan` 时决定 `defer_heavy_to_train` 或 `inline_full_before_handback`。

## 3. Phase 2 架构契约（独立后续任务）

Phase 2 在本仓落地集中测试列车与 Monitor AI，并在验收后将 `test/mainline-test-train-policy.json` 置为 `"enabled": true`：

1. **主干形态与双水位**：允许多张通过 Tier 1 + RVF 的任务直落本地 `main`，列车按 `(osPlatform, cpuArch, nodeVersion)` 维护独立水位 `last_green_<platform>_sha`（本地部署按当前平台水位核验，不另设集成分支）；
2. **共享验证收据池与断点增量全量账本**：在主机隔离目录（或本机受控共享缓存）按 `(treeOid, suiteScope, runtimeEnvironmentKey)` 与 `web-ui` / `packages/desktop` 子树 OID 留存已验证收据，供 `base-branch-sync` 与 `local-redeployment-validation.ts` 复核并 0 秒复用；并针对修复循环提供分片/文件级断点增量补测账本，避免修 1 个测试就重跑整套 795 文件；
3. **集中测试列车**：复用通用 `task command-execution` 与独立只读 worktree，单飞合批推进 `main` 全量验证（包含 `runtime-integration`、`precommit-safe` 与按子树 OID 判定的 `web:test`）；
4. **Monitor AI 归因与选项 A 自修边界**：
   - 先做 2/2 确定性排抖与跨文件污染告警（防把串扰假红误归因）；
   - 结合 `task-commit-integration-provenance`、跨机 `Kanban-Origin-*` commit trailer 与 `git bisect` 定位首坏提交与责任任务；
   - **选项 A**：浅层确定性冲突（类型/格式/导入/跨卡小合并冲突/测试 fixture 冲突，或原卡已 `Done` / 跨机已迁出围栏）由 Monitor AI 在独立修复 worktree 自修并复验；涉及活跃原卡的深层业务回归经 `kanban task message` 回派原 task；
5. **多机 / 多 Kanban 实例边界**：每台物理机各自运行本地并发闸门与本机列车（互不跨机抢锁）；跨机合入通过 commit trailer 保留原 `instanceId / taskId` 以支持跨机归因，异构 OS 平台路径由 `platformSpecificPathGlobs` 路由到对应平台验证或 CI 兜底。
