---
name: cline-kanban-mainline-test-monitor
description: 运行基线集中测试列车（Mainline Test Train），推进按平台隔离的 last_green_<platform>_sha 水位，并在失败时执行 2/2 确定性排抖、跨文件污染甄别、多源归因（trailer / provenance / git bisect）与选项 A 自修或回派。
---

# 基线集中测试列车与 Monitor AI 规程

本 skill 面向负责守护本地 `main` 质量水位的 Monitor AI 或值班清空列车任务，配合 `test/mainline-test-train-policy.json`（`"enabled": true`）与独立 producer CLI（`scripts/run-mainline-test-train.ts`）使用。

## 1. 运行列车与查看水位

始终使用 Node 22（与共享 `node_modules` 的原生 ABI 一致），通过单飞列车入口推进当前平台水位（不阻塞并行任务卡走 `medium-test` / `light-test` 的 `web:test` 与 `check:task`）：

```bash
npm run train:status   # 只读查看当前平台 last_green_<platform>_sha 水位与最近一趟结果
npm run train:run      # 在独立只读 detached worktree 合批验证 main 并推进水位；失败时自动执行排抖与归因
npm run train:triage   # 对最近一趟失败（或 --run-id <id>）重新生成 2/2 排抖与归因报告
```

- **单飞保证**：若同仓同平台已有存活列车在跑，`train:run` 返回 `already_running` 并直接退出，不叠加并发负载。
- **0 秒复用**：相同 `treeOid` 与平台环境自动复用 `SharedValidationReceiptStore`；纯后端改动自动复用 `web-ui-subtree`（含 `@runtime-*` 传递依赖摘要）收据，无需重复跑前端全量。
- **部署复用**：列车落盘的 `cline-kanban-shared-validation-receipt` 会被 `local-redeployment` 自动发现并在 `prepare-source-validation-with-evidence-reuse.mjs` 中密码学校验后 0 秒复用。

## 2. 失败排抖与归因原则（绝不误伤无辜提交）

1. **2/2 隔离排抖**：对失败测试文件逐一隔离复跑 2 次：
   - **0/2 失败**（隔离全绿）：判定 `suspected_flake_or_cross_file_pollution`。若该文件位于 `runtime-integration-parallel`，报告会建议将其移入 `test/runtime-integration-serial-files.ts`，**禁止归咎于原业务提交**；
   - **1/2 失败**：判定 `intermittent_flake`，上报核查；
   - **2/2 失败**：判定 `deterministic_regression`，进入 `git bisect` 二分定位 `firstBadCommitSha`。
2. **多源责任归因**：按优先级依次检查：① 提交信息中的跨机 `Kanban-Origin-Instance-Id` / `Kanban-Origin-Task-Id` trailer；② 本机 `task-commit-integration-provenance.json` 的精确 SHA 与 `stablePatchId`；③ 退回 `commit_only`。

## 3. 选项 A 处置边界

严格按归因报告的 `remediationAction` 执行：

- **`auto_fix_in_isolated_worktree`（Monitor AI 独立自修）**：
  - 适用情形：浅层确定性故障（`typecheck_error`、`biome_lint_or_format`、`missing_or_renamed_import`、`small_cross_task_fixture_drift`），或责任原卡已 `Done`（`trash`）、已跨机迁出/受执行围栏保护、或本机无活跃卡。
  - 执行方式：在独立修复 worktree 中最小化修复、执行定向测试与 `npm run check:task`（必要时用 `npm run check:full:incremental` 断点补测）、按 `AGENTS.md` 执行简化 RVF，并在获授权时经 `base-branch-sync` 交回本地 `main` 后重跑 `npm run train:run` 推进水位。
- **`dispatch_back_to_active_task`（回派原活跃任务）**：
  - 适用情形：本机存在活跃非 `Stop` 原任务（`in_progress` / `review` / `validation`）且属于深层业务回归。
  - 执行方式：使用报告生成的 `taskMessageDispatchPlan`，以空闲队列方式投递（绝不中断对方正在进行的工具调用）：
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
  - 适用情形：原任务存在用户显式 `Stop`、跨机远端深层回归无本机活跃副本、或疑似并行跨文件污染/偶发抖动需策略拍板。

## 4. 严守底线

- 绝不绕过 `Stop`、跨实例迁出围栏或已结案 `Done` 卡的执行禁止边界。
- 绝不在列车失败时强行推进 `last_green_<platform>_sha`。
- 绝不自行 `git push` 远端或未经明确授权执行本地部署。
