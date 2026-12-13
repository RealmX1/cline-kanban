# 简化 RVF：跨轮快照起点、测试分档与归档细则

## 跨轮快照起点边角规则

- 首轮用 `git merge-base <baseRef> HEAD`；后续轮次用上一轮 review 快照的 `snapshotCommit`，将上一轮修复纳入本轮审核。
- 两轮之间同步过 base 时改用 `merge-base`；上一轮快照提交已被回收时改用那份快照 JSON 里的 `head`。
- 上述两种回落起点看不到对上一轮未提交改动的回退，prompt 中需附上一轮快照提交或 `review.patch` 供参照。

## 修复后的测试分档与列车规则

- 修复附测试；统一先跑 `npm run check:task`（含 biome、增量 typecheck、按需 `web:typecheck`/`web:test`、高扇出预算收敛的 `precommit-safe` 单测与领域集成测试，纯后端改动自动跳过前端），并对所有本次修复点补齐定向回归测试。
- **普通低风险卡（`highBlastRadius=0`）不要在 RVF 收尾自动补跑 25+ 分钟的 `npm run check:full`**：Phase 1 过渡期内普通卡以 `check:task` + 定向测试交付，跨卡全量回归集中到部署前或清空列车消化。
- **预算截断溢出处理**：若 `highBlastRadius=0` 但 `check:task` 汇总报告存在被 60 项预算截断的 `precommit-safe` 溢出单测（如改了未入高扇出清单的共享模块），优先仅对未覆盖的关键溢出文件跑 `npm run test:guarded -- --project precommit-safe <溢出测试文件...>`；仅当溢出跨多子系统且人工筛文件不现实时再退回走 `medium-test` 的 `npm run test:precommit`，不必动用 `check:full`。
- **Phase 2 集中列车**：`test/mainline-test-train-policy.json` 启用（`enabled: true`）且经 5 维决策适合上列车时，同样以 `check:task` 交付、由基线集中列车合批覆盖全量。
- **仅以下情况**在宿主并发闸门保护下显式运行 `npm run check:full`：用户当次明确要求全量、本任务本身属于部署/清空列车回归、或命中高扇出核心基础设施路径且尚无集中列车覆盖（仅前端大面影响时可单独补跑 `npm run web:test:full`）。
- guarded 测试运行期间不得修改工作区。

## 归档目录与白/黑名单

- 归档到本机持久目录：`~/.local/share/cline-kanban/task-archives/<taskId>-<简述>/rvf-<日期>/`。
- **必须包含**：整个 `$R`（各席 `invocation-*.stdout` 先 gzip 压缩）、整合稿与发现表、必有的 `report-to-user.md`。
- **禁止放入**：整仓拷贝、全量测试日志（仅留汇总行和失败段）、commit/sync/deploy 材料、构建缓存。
- 原文含本机绝对路径，**不得入仓库**；仓库内确需记录时只写去掉本机路径的摘要。
