---
name: cline-kanban-simplified-review-and-validated-fix
description: 任务实现收尾时运行简化 RVF。优先并行派异构独立审核者（至少交付两席）；主 agent 逐条核实并修复，修复 diff 再由一席（默认 Antigravity）定向复审。用于宣告完成或进入 review 之前，跳过纯调查、只出方案和 trivial 改动。
---

# 简化 RVF：独立审核 → 核实并修复 → 修复复审

**以本机 main 为准**：读主仓（`git rev-parse --path-format=absolute --git-common-dir` 父目录），worktree 副本可能旧。`$L` 指主仓 `.codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs`，`$R` 指本轮独立目录。

## 何时用 / 跳过

- 实现完成后、宣告完成 / 进 review / 注册 PDV 前运行（修复改行为且已注册 PDV 须 reconcile）；已收尾未验收补跑。跳过：纯调查、只出方案、纯文档或 trivial（一两行无行为变化，汇报一句说明）；用户指定优先。

## 1. 快照与材料

- 先过 `npm run check:task` 再打快照派审，不与审核并行跑全量检查；快照后至普通首审结束不改工作树。可直接以本轮私有归档目录作为 `$R`，避免后台写入时搬移。
- 打快照：`node "$L" snapshot --worktree <工作树> --round-dir "$R" --label review --from <起点>`（首轮 `git merge-base <baseRef> HEAD`，后续轮用上轮 `snapshotCommit`；跨轮回落见 [testing-and-archive-rules.md](references/testing-and-archive-rules.md)）。
- **只给原文**：Initial Prompt（`task get-current-task` 存文件）、用户答复原文、批准方案路径。**禁给**摘要、改动清单、主 agent/上轮结论、时间压力或引导语。

## 2. 派审核者

- 独立异构评审优先给 launch 加 `--delegate`，跨设备用 `--execution-instance <稳定实例 ID>`（隐含委派，仅 Claude）。先用 `kanban delegate discover --agent <宿主> [--execution-instance <ID>]` 核对目标可用性与模型，按下文席位策略传 `--model`，保留自审排除。委派席只读，脚本自动附本轮冻结补丁。把获准需求原文直接写入 prompt，不能只写外部文件路径。失败先查原执行，不得自动换机。未启用委派时保留原生路径。

- 先 `node "$L" seats --exclude-model <主 Agent 模型>`（或 `seats`）查可用方与动态当代模型，优先并行派全部不同 provider 的非自审可用方（`codex`/`agy`/`claude`，同模型/同家族自审不计席）；跨 provider 已满两家不再同源补位。跨 provider 不足两家时，从**全部可用 provider（含主 Agent 所属 provider）**选取**当代不同模型家族**补位（如 `--seat agy --profile backup --seat-name agy-carbon`，默认以 Gemini 4 Carbon 对照 4 Neon；若主模型为 Carbon 则对调选 Neon，或直接按 `seats --exclude-model` 推荐组合派席），**严禁回退上一代模型**（已移除 `gpt-6.2-astra`/`gpt-6.2-sol` 硬编码）。
- 各席同份 prompt（[review-prompt-template.md](references/review-prompt-template.md)）后台启动：
  `node "$L" launch --seat <codex|agy|claude> --worktree <工作树> --round-dir "$R" --prompt-file "$R/material/prompt.md"`（`claude` 加 `--claude-permission-mode <taskAgentPermissionMode>`）。脚本细节见 [reviewer-harnesses.md](references/reviewer-harnesses.md)。
- 审核者只报告、不改工作树、不写运行中 Kanban、禁全量/E2E（注 `KANBAN_RVF_REVIEWER_SESSION=1`）；不设时限，靠后台通知等（禁 sleep；轮询 ≥5 分）。
- `interrupted` 先 `resume --seat-dir "$R/seats/<席位>"`。委派先查原回合，已完成直接收回；确认失败且可续接时在原会话恢复一次。仍在运行、身份不符、查询失败或终态未知时禁止补派，保留原席等待核实。只有确认已结束且不能再续接才用 `--seat-name <席位>-2` 补位，不能根据命令非零退出或缺少报告直接重开。原生 `unavailable` 写 30 分钟缓存（`--force-recheck-seat` 复探）。**不足两席属降级，须补足 ≥2 席才收尾**。
- `node "$L" summary --round-dir "$R"` 核对席位表，「工作树变化」有标记须查明并汇报。

## 3. 整合与 4. 核实修复

- 等全席交付或确认不可用再汇总，保留原报告。发现表：`编号｜来源及位置｜严重度｜判定｜依据｜修复｜测试`，附注/沿用设计/未覆盖/不成立全入表。
- **此时才考虑一次可选追加**。验证强度存疑、有资源风险或方案取舍明显时，依[首报后试点](references/after-review.md)后台并行追加，立即继续核实和修复。首审材料和提示完全不变，追加不计交付数、不补派、不等齐；修复复审不追加。
- **先核实再修**：复现/读代码/写失败测试；Codex 沙箱 EPERM/SQLite 锁与未检 E2E 须沙箱外复现或说明取舍。可派 subagent（给原文与整合稿，并行划清文件归属）。
- 成立项必修或说明权衡；新发现单列；仅范围/取舍/偏离需求上报用户。修复附测试，先 `npm run check:task` + 定向回归；溢出与列车见 [testing-and-archive-rules.md](references/testing-and-archive-rules.md)。

## 5. 修复复审与 6. 收尾归档

- 修复测试完、提交前打快照：`node "$L" snapshot --worktree <工作树> --round-dir "$R" --label fix --from <review 的 snapshotCommit>`（`changedPaths` 空跳过）。
- 派一席审修复 diff：默认 `agy`（若主 Agent 同为 `agy` 默认家族则用 `--seat agy --profile backup --seat-name agy-carbon` 异家族对照；若主模型为 Carbon 则用默认 Neon），不可用降级 `claude` 或 `codex` 当代席位（并发/安全可加派 `codex`；不回退上一代模型），`--round-dir "$R/fix-review"`（`--min-delivered 1`），只给原文（可附保留项纯事实清单）。复审发现同样按 3–4 步整合核实处理。默认只复审一层，不索要通过/不通过；追加复查须确认值得并传 `--recheck-justification "<依据>"`。
- 修复改变了部署影响（新增协议/schema/依赖/CLI 入口等）时，按 PDV authoring Step 7 追加声明（`declare-impact` 只增不减）。
- **派审时与结束时各记一条 Kanban progress**。同步 `main` 按真实授权执行。
- 已追加的轮次在最终裁量时用 `node "$L" supplement-summary --round-dir "$R" --close` 读已有意见。按当前候选逐项核实，缺证不投票，确证严重问题及时处理。普通首报统计单列。
- 汇报首段固定：派出/交付席数与模型；发现/成立/修复数；审核区间（`fromCommit..snapshotCommit`）；修复复审席位、结果及之后是否有未审核改动；随后写修复、未修理由、待定项与归档路径。
- 主 Agent 在报告末尾另写 TL;DR。对照最新确认的完整实施计划，点名已实现的功能，简述验证结果、本阶段未完事项及后续阶段目标，标明按需扩展。确认无余项时明说，缺少依据时标明未知。审核轮次结束不能推断整份计划完成。
- 归档至 `~/.local/share/cline-kanban/task-archives/<taskId>-<简述>/rvf-<日期>/`（stdout 先 gzip，必含 `report-to-user.md`，详则见 [testing-and-archive-rules.md](references/testing-and-archive-rules.md)）。
