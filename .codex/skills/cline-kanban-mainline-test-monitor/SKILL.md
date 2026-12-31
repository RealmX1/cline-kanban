---
name: cline-kanban-mainline-test-monitor
description: 运行基线集中测试列车（Mainline Test Train），推进按平台隔离的 last_green_<platform>_sha 水位，并在失败时执行 2/2 确定性排抖、跨文件污染甄别、多源归因（trailer / provenance / git bisect）与选项 A 自修或回派。
---

# 基线集中测试列车与 Monitor AI 规程

本 skill 面向负责守护本地 `main` 质量水位的 Monitor AI 或值班清空列车任务，配合 `test/mainline-test-train-policy.json`（`"enabled": true`）与独立 producer CLI（`scripts/run-mainline-test-train.ts`）使用。

## 1. 运行列车、防抖触发与查看水位/告警

使用本机 Kanban 固定的 Node 解释器（统一目标为 Node 26，迁移期间保留旧平台）。跨机核对完整版本、原生 ABI 及安装摘要，禁止直接在共享 `node_modules` 上跨版本重编。通过列车入口推进当前平台水位（不阻塞并行任务卡走 `medium-test` / `light-test` 的 `web:test` 与 `check:task`）：

```bash
npm run train:status                         # 只读查看当前平台水位、最近运行记录与 latestAlert（含 remediationDispatch 派单状态）
npm run train:run                            # 在独立只读 detached worktree 合批验证 main 并推进水位；失败时自动执行排抖与归因
npm run train:trigger -- --detached          # 防抖触发（90s/300s 合并），失败落盘 latest-alert 后自动触发选项 A 幂等处置调度
npm run train:trigger -- --force-rerun-failed # 红灯期显式覆盖 already_failed_recorded 短路强制重跑
npm run train:run -- --target-commit <40 位 SHA>        # 精确验证 main 链上的指定提交；早于水位的提交不会改写水位
npm run train:trigger -- --dispatch-recorded-failure-only # 只为当前提交已记录的失败补告警与派修，不启动新列车
npm run train:triage                         # 对最近一趟失败（或 --run-id <id>）重新生成 2/2 排抖与归因报告
npm run train:launchd -- status              # 检查本机 LaunchAgent 自动触发代理安装与运行状态
```

- **在途检查**　先看 `train:status` 的 supervision。前车未结束时允许新目标相隔至少 30 分钟在第二槽运行，受限重试例外；重型测试仍串行。超过半小时本身不说明进程卡死。
- **中断与分级**　仅有环境或证据中断时保留上次可信结论，查看 aborted 运行与重试时间。遇到真实篡改先隔离核实。assessment 是风险建议，严禁用其替代严格绿证、部署收据和交回门禁。恢复后核对项目警告已消除。
- **环境故障**：缺 Python 3.11+、tmux 或 Playwright Chromium，或主仓已装依赖与目标提交的锁文件不一致时，返回 `environment_blocked`（退出码 3），不写失败记录、不派修；按 `missingHostTools` 的原因补齐后重跑。
- **0 秒复用**：相同 `treeOid` 与平台环境自动复用 `SharedValidationReceiptStore`；纯后端改动自动复用 `web-ui-subtree`（含 `@runtime-*` 传递依赖摘要）收据，无需重复跑前端全量。
- **部署复用**：列车落盘的 `cline-kanban-shared-validation-receipt` 会被 `local-redeployment` 自动发现并在 `prepare-source-validation-with-evidence-reuse.mjs` 中密码学校验后 0 秒复用。

## 2. 失败排抖与归因原则（绝不误伤无辜提交）

1. **2/2 隔离排抖与静态阶段基线核验**：
   - 对失败测试文件逐一隔离复跑 2 次：**0/2 失败**判定 `suspected_flake_or_cross_file_pollution`（若位于 `runtime-integration-parallel` 建议移入 `test/runtime-integration-serial-files.ts`，**禁止归咎于原业务提交**）；**1/2 失败**判定 `intermittent_flake` 上报核查；**2/2 失败**判定 `deterministic_regression` 进入 `git bisect` 二分定位 `firstBadCommitSha`；遇到信号中断或基础设施异常按 fail-closed 直接上报。
   - 对静态阶段失败（`biome`/`typecheck`/`web:typecheck`）先校验前序绿基线再按阶段命令二分定位首坏提交。
2. **多源责任归因**：按优先级依次检查：① 提交信息中的跨机 `Kanban-Origin-Instance-Id` / `Kanban-Origin-Task-Id` trailer；② 本机 `task-commit-integration-provenance.json` 的精确 SHA 与 `stablePatchId`；③ 首坏提交带入的提交上的部署影响声明（声明完整且全部来自本机本工作区的同一任务时才用于认定责任，其余只作线索；写在归因报告旁的 `.deploy-impact.json`）；④ 退回 `commit_only`。

## 3. 选项 A 处置边界与自动调度闭环

`train:trigger` 落盘 `open` 告警（`latest-alert-<baseRefHash>-<platformKey>.json`）后，会由外部独立调度器 `mainline-train-alert-remediation-dispatcher.ts` 按 `test/mainline-test-train-policy.json` 的 `alertRemediationDispatch` 策略执行单飞幂等自动处置（不侵入 Kanban 运行时核心，全部写动作统一经 Kanban CLI），并将回执写入 `latest-alert.remediationDispatch`：

- **短路、告警补建与有界冷却补派**：后续 `launchd` 巡检命中 `already_failed_recorded` 时，若回执已为终态（已确认 `dispatched` / `reused_existing` / `escalated` / `skipped_disabled` / 账本终态 `delivery_failed`）直接零锁 `<50ms` 短路；若此前经手动 `train:run` 跑红尚未落盘 `latest-alert`，巡检自动从失败运行记录补建 `open` 告警并调度；对上次因运行时临时离线落盘 `failed`（满足 `attemptCount < maxRetryAttempts`）或仍处于 `accepted_pending_submit_confirmation` 待对账态的告警，经 `retryCooldownMinutes` 冷却期后执行一次轻量补派/对账（不重跑测试列车；写盘前先预登记 attempt 租约防磁盘故障诱发风暴）。

严格按归因报告的 `remediationAction` 执行：

- **`auto_fix_in_isolated_worktree`（Monitor AI 独立自修）**：
  - 适用情形：浅层确定性故障（`typecheck_error`、`biome_lint_or_format`、`missing_or_renamed_import`、`small_cross_task_fixture_drift`），或责任原卡已 `Done`（`trash`）、已跨机迁出/受执行围栏保护、或本机无活跃卡。
  - 自动调度方式：先经只读 `kanban task list --include-moved-out` 按失败快照指纹检索未结案 Monitor 修复卡（含已迁出对端实例的卡片，命中直接 `reused_existing` 绝不重复建卡；若上次建卡/启动半途失败停在未启动状态则仅补调 `task start`）；未命中则按 `task create --preview` 获取 `resolvedSettingsFingerprint` → `task create --base-ref <baseRef> --start-in-plan-mode <policy> --expect-resolved-settings-fingerprint <fp>` 创建 1 张修复卡，并在开启 `autoStartMonitorFixTask` 时调用 `task start` 唤醒。
  - 修复执行方式：在独立修复 worktree 中最小化修复、执行定向测试与 `npm run check:task`（必要时用 `npm run check:full:incremental` 断点补测）、按 `AGENTS.md` 执行简化 RVF，并在获授权时经 `base-branch-sync` 交回本地 `main` 后重跑 `npm run train:run` 推进水位。
- **`dispatch_back_to_active_task`（回派原活跃任务）**：
  - 适用情形：本机存在活跃非 `Stop` 原任务（`in_progress` / `review` / `validation`）且属于深层业务回归。
  - 执行方式：自动调度器先经只读复核目标卡最新 `Stop`/跨机围栏/列状态，再用报告生成的 `taskMessageDispatchPlan` 以空闲队列方式投递（绝不中断对方正在进行的工具调用），严格校验 `terminal_delivery_status`（区分已确认送达与待确认排队对账，遇 `Stop`/跨机围栏/`Done`/缺失状态一律 fail-closed）：
    ```bash
    "$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH" task message \
      --project-path "<主仓库绝对路径>" \
      --task-id "<taskId>" \
      --source cli \
      --deliver-when-agent-idle \
      --max-wait-for-agent-idle-ms 3600000 \
      --idempotency-key "<idempotencyKey>" \
      --prompt "<prompt>"
    ```
- **`escalate_to_user`（上报用户）**：
  - 适用情形：原任务存在用户显式 `Stop`、处于搁置（Shelved）或非活跃执行列、跨机远端深层回归无本机活跃副本、疑似并行跨文件污染/偶发抖动，或无法可靠读取工作区索引/归因/Stop 状态（fail-closed）；自动调度器不建卡、不派修，落盘清晰 `escalated` 回执防止静默丢失或触发风暴。

## 4. 严守底线

- 绝不绕过 `Stop`、跨实例迁出围栏或已结案 `Done` 卡的执行禁止边界。
- 绝不在列车失败时强行推进 `last_green_<platform>_sha`。
- 绝不自行 `git push` 远端或未经明确授权执行本地部署。
