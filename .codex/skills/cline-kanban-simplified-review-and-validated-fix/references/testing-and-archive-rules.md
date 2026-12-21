# 简化 RVF：跨轮快照起点、测试分档与归档细则

## 跨轮快照起点边角规则

- 首轮用 `git merge-base <baseRef> HEAD`；后续轮次用上一轮 review 快照的 `snapshotCommit`，将上一轮修复纳入本轮审核。
- 两轮之间同步过 base 时改用 `merge-base`；上一轮快照提交已被回收时改用那份快照 JSON 里的 `head`。
- 上述两种回落起点看不到对上一轮未提交改动的回退，prompt 中需附上一轮快照提交或 `review.patch` 供参照。

## 修复后的测试分档与列车规则

- 修复附测试；统一先跑 `npm run check:task`（含 biome、增量 typecheck、按需 `web:typecheck`/`web:test`、高扇出预算收敛的 `precommit-safe` 单测与领域集成测试，纯后端改动自动跳过前端），并对所有本次修复点补齐定向回归测试。
- **普通低风险卡（`highBlastRadius=0`）不要在 RVF 收尾自动补跑 25+ 分钟的 `npm run check:full`**：普通卡以 `check:task` + 定向测试交付，跨卡全量回归集中到主线测试列车（`train:trigger` / `train:run`）与部署前验证消化。
- **预算截断溢出处理**：若 `highBlastRadius=0` 但 `check:task` 汇总报告存在被 60 项预算截断的 `precommit-safe` 溢出单测（如改了未入高扇出清单的共享模块），优先仅对未覆盖的关键溢出文件跑 `npm run test:guarded -- --project precommit-safe <溢出测试文件...>`；仅当溢出跨多子系统且人工筛文件不现实时再退回走 `medium-test` 的 `npm run test:precommit`，不必动用 `check:full`。
- **Phase 2 / 2.1 集中列车与确定性规划**：`test/mainline-test-train-policy.json` 已启用（`enabled: true`），交回前以 `npm run sync:plan-validation` 执行 5 维适用性规划；命中契约快门时走 `npm run sync:tier1-contract-gate` 原子串联 `check:task` 与契约护栏单测，适合上列车（`defer_heavy_to_train`）时以 Tier 1 交付、由防抖基线列车合批覆盖全量并在红灯时自动执行 Monitor AI 归因与选项 A 处置调度。
- **仅以下情况**在宿主并发闸门保护下显式运行全量（修复循环优先 `npm run check:full:incremental` 断点补测，纯后端可附 `--skip-web`；必要时再用 `npm run check:full`）：用户当次明确要求全量、本任务本身属于部署/清空列车回归、或命中高扇出核心基础设施路径且规划路由落入 `inline_full_before_handback`（仅前端大面影响时可单独补跑 `npm run web:test:full`）。
- guarded 测试运行期间不得修改工作区。

## 归档目录与白/黑名单

- 归档到本机持久目录：`~/.local/share/cline-kanban/task-archives/<taskId>-<简述>/rvf-<日期>/`。
- **必须包含**：整个 `$R`（各席 `invocation-*.stdout` 先 gzip 压缩）、整合稿与发现表、必有的 `report-to-user.md`。
- 有[首报后追加](after-review.md)时，使用持久的本轮目录。普通席只压缩 `seats/` 内已结束的输出。独立的 `follow-up/` 由追加进程在各席结束后自行压缩 stdout，保留截止记录和迟到结果。不得移动、截断或清除活跃目录。
- **禁止放入**：整仓拷贝、全量测试日志（仅留汇总行和失败段）、commit/sync/deploy 材料、构建缓存。
- 原文含本机绝对路径，**不得入仓库**；仓库内确需记录时只写去掉本机路径的摘要。
