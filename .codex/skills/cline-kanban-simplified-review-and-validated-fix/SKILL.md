---
name: cline-kanban-simplified-review-and-validated-fix
description: 任务实现收尾时运行简化 RVF。优先并行派异构独立审核者（至少交付两席）；主 agent 逐条核实并修复，修复 diff 再由一席（默认 Antigravity）定向复审。用于宣告完成或进入 review 之前，跳过纯调查、只出方案和 trivial 改动。
---

# 简化 RVF：独立审核 → 核实并修复 → 修复复审

以本机 main 上的版本为准：本 skill 和脚本都读主仓库（`git rev-parse --path-format=absolute --git-common-dir` 的父目录）里的，任务工作树里的副本可能是旧版。下文 `$L` 指主仓库的 `.codex/skills/cline-kanban-simplified-review-and-validated-fix/scripts/launch-rvf-reviewer.mjs`，`$R` 指本轮目录（会话临时目录下新建，结束时归档）。

## 何时用

- 任务实现完成后、宣告完成 / 进入 review / 注册 PDV 前运行；修复改变了可观察行为且已注册 PDV 时，按 `cline-kanban-post-deploy-verification-authoring` 做 reconcile。
- 进行中任务在下一次实现收尾时用；已收尾但未交用户验收的补跑一轮。
- 跳过：纯调查、只出方案、纯文档或 trivial 改动（一两行且无行为变化）。跳过时在汇报里用一句话说明原因。
- 用户当次另有指定（审核者、模型、effort、范围、时限、是否跑）时，以用户的说法为准。

## 1. 快照与材料

- 先过 **Tier 1 受影响检查**（`npm run check:task`）再打快照与派审，不与审核并行跑全量检查；快照后至审核结束不改工作树。
- 快照：`node "$L" snapshot --worktree <工作树> --round-dir "$R" --label review --from <起点>`。它把当前工作状态（含未提交、未跟踪的改动）写成一个不挂 ref 的提交，记入 `$R/material/review-snapshot.json`。
- 起点：首轮用 `git merge-base <baseRef> HEAD`；之后每轮用上一轮 review 快照的 `snapshotCommit`，上一轮的修复就在本轮审核范围内。两轮之间同步过 base 时改用 merge-base；上一轮快照提交已被回收时改用那份快照 JSON 里的 `head`。这两种起点看不到对上一轮未提交改动的回退，prompt 里要附上一轮的快照提交或 `review.patch` 供参照。
- 需求材料只给原文：本任务 Initial Prompt（`task get-current-task` 读出后存成文件）、上一轮之后用户的答复与要求（摘原文）、用户批准的方案（只给路径，不重写）。没有的就不放。
- 不给实现摘要、改动清单、主 agent 的结论或担心之处、上一轮的结论、时间压力，也不写「重点看 X」之类的引导。

## 2. 派审核者

- 先用 `node "$L" seats` 查看可用提供方，并行派出全部可用提供方（`codex` / `agy` / `claude`，主 agent 自审不计席）；有席禁用或不可用但其余已满两家不同提供方时直接交付，不再用同提供方顶替。可用提供方不足两家且需 Codex 补位时，改用 `--seat codex --profile backup --seat-name codex-astra`（GPT-6.2 Astra · high）。
- 各席用同一份 prompt（文末模板），各自后台启动：
  `node "$L" launch --seat <codex|agy|claude> --worktree <工作树> --round-dir "$R" --prompt-file "$R/material/prompt.md"`，`claude` 席另加 `--claude-permission-mode <本任务权限档>`（可直接用 `task get-current-task` 的 `taskAgentPermissionMode`）。
- 脚本固定模型与参数，清理会话身份并注入 `KANBAN_RVF_REVIEWER_SESSION=1`（拦截审核席跑全量测试及真实浏览器 E2E），记录会话、用量与工作树指纹，报告写入 `$R/seats/<席位>/report.md`；细节与手工兜底见 [审核者 harness 说明](references/reviewer-harnesses.md)。
- 审核者只报告、不改工作树、不对运行中 Kanban 做写操作；可跑局部命令与测试（临时文件放仓库外），遵守 AGENTS.md。
- 不设执行时限，靠后台完成通知等待，不 sleep 轮询；只能轮询时间隔不短于 5 分钟。
- 某席 `interrupted`：先用 `node "$L" resume --seat-dir "$R/seats/<席位>"` 续接原会话；确认无法续接后再用 `--seat-name <席位>-2` 重派。
- 某席 `unavailable`（本机禁用、未安装、额度/登录失败）：临时失败按席位+模型写入短 TTL 缓存（默认 30 分钟，`--force-recheck-seat` 可复探，交付自清）；同窗口内不重复拉起，已交付不足两席时按本节补位规则补足。
- 交付不足两席是降级轮次，补足至少两席才能收尾。
- 席位表：`node "$L" summary --round-dir "$R"`。「工作树变化」一栏有标记时，查明改动来源并在汇报里说明。

## 3. 整合

- 等每一席都交付，或已确认不可用、按用户要求停止，再读报告汇总。各席报告原样保留。
- 发现表每条一行，列为：编号｜来源及原文位置｜严重度｜判定｜依据｜修复｜测试。审核者的附注、「沿用既有设计」提示和未覆盖说明也要入表并给出判定，不因为是附注就略过。认为不成立的也列出来，在核实阶段写明理由。

## 4. 核实并修复

- **先核实再修**：逐条复现、读代码，或先写一个会失败的测试，判定成立、部分成立或不成立。不成立的写明依据。
- Codex 沙箱里出现的 EPERM、SQLite 锁等失败，先在沙箱外复现再下判定；审核者因沙箱限制记入「未检查部分」的真浏览器 / E2E 核验项，按改动风险由主 agent 在沙箱外补跑或说明取舍。
- **谁来做**：主 agent 自己做，或按组派 subagent。核实用的 subagent 要同时拿到审核原文和整合稿。并行修改时先划清文件归属，不让两个 subagent 改同一个文件。
- 每条成立项要么有修复，要么写明不修的理由（含复杂度与收益权衡，不必为极罕见低收益边角叠补丁）。核实中发现的新问题一并处理，在汇报里单列。
- **测试**：修复附测试；统一先跑 `npm run check:task`（含 biome、增量 typecheck、按需 `web:typecheck`/`web:test`、高扇出预算收敛的 `precommit-safe` 单测与领域集成测试，纯后端改动自动跳过前端），并对所有本次修复点补齐定向回归测试。**不要在普通低风险卡（`highBlastRadius=0`）的 RVF 收尾阶段自动补跑 25+ 分钟的 `npm run check:full`**——Phase 1 过渡期内普通卡以 `check:task` + 定向测试收尾交付，跨卡全量回归集中到部署前或清空列车统一消化；若 `highBlastRadius=0` 但 `check:task` 汇总报告存在被预算截断的 `precommit-safe` 溢出单测（例如改动了未列入高扇出清单的共享模块），优先仅针对未覆盖的关键溢出文件跑 `npm run test:guarded -- --project precommit-safe <溢出测试文件...>`（避免重跑已通过的前 60 个及无关单测），仅当溢出跨多子系统且人工筛文件不现实时再退回走 `medium-test` 的 `npm run test:precommit`，不必动用 25+ 分钟的 `check:full`。Phase 2 列车启用（`test/mainline-test-train-policy.json` 的 `enabled: true`）且经 5 维决策适合上列车时，同样以 `check:task` 交付、由基线集中列车合批覆盖全量。**仅当**用户当次明确要求全量、本任务本身属于部署/清空列车回归、或命中高扇出核心基础设施路径且尚无集中列车覆盖时，才在宿主并发闸门保护下显式运行 `npm run check:full`（仅受前端大面影响时可单独补跑走 `medium-test` 的 `npm run web:test:full`，不必陪跑根全量）。guarded 测试运行期间不改工作区。
- **上报**：只把涉及范围、取舍、偏离原需求的问题带回给用户（用户原话「在有必要性的情况下，Elevate 给我」），其余自行决定。

## 5. 修复复审

- 修复与测试完成后、提交之前，打修复快照：`node "$L" snapshot --worktree <工作树> --round-dir "$R" --label fix --from <review 快照的 snapshotCommit>`。`changedPaths` 为空就跳过本步。
- 派一席只审修复 diff：默认 `agy`，不可用时依次用可用 `claude` 或 `codex --profile backup`（仅动态可验的并发/安全修复可按需改用或加派 `codex`）。用 `--round-dir "$R/fix-review"`（`--min-delivered 1`）；材料同第 1 步，不给整合稿、核实结论或引导语，仅当主审存在按既有契约/方案保留不改的项时，可附纯事实清单（条目与对应位置）。
- 复审发现照第 3、4 步处理。默认只复审这一层，不以「无发现」作放行门槛，也不向审核者索要「通过/不通过」结论；若复审后改动仍大且确需追加复查，必须先回答元问题：**该复查是否值得？上一轮是否产出了足够有价值的有效发现？**确认值得时传 `--recheck-justification "<简要依据>"` 留痕，否则就此收尾，余下改动由测试与后续轮次覆盖。不询问用户。

## 6. 收尾、汇报与归档

- 提交与同步本机 `main` 按本任务的实际授权执行。
- 派出审核时、本轮结束时各记一条 Kanban progress。
- **汇报**首段固定写：派出几席、交付几席及实测模型；发现几条、成立几条、修了几条；审核区间（review 快照的 `fromCommit..snapshotCommit`）；修复复审的席位与结果，以及复审之后是否还有未经独立审核的改动。之后写修了什么、哪些没修及原因、待用户决定的事项、归档位置。
- **归档**到本机持久目录 `~/.local/share/cline-kanban/task-archives/<taskId>-<简述>/rvf-<日期>/`：整个 `$R`（各席 `invocation-*.stdout` 先 gzip）、整合稿与发现表，以及必有的 `report-to-user.md`。不存整仓拷贝、全量测试日志（只留汇总行和失败段）、commit/sync/deploy 材料和构建缓存。原文含本机绝对路径，不入仓库；仓库里需要记录时，写去掉本机路径的摘要。

## 审核 prompt 模板

```
请独立审核一项工作，并报告你发现的问题。

- 仓库：<工作区绝对路径>（一个 git worktree）。
- 审核对象：`git diff <fromCommit> <snapshotCommit>`。<snapshotCommit> 是审核开始时工作区的快照提交，包含当时尚未提交的改动；提交说明见 `git log <fromCommit>..HEAD`。
- 这项工作的原始需求：
  - <路径>：Kanban 任务 <taskId>（项目 <主仓库路径>）的 Initial Prompt 原文。
  - <路径>：之后用户的答复与要求（原文摘录）。
  - <路径>：用户批准的方案。

你负责审核并把发现反馈回来；修复不由你负责，请不要修改这个 worktree 里的源码，也不要暂存或提交。需要时可以运行命令和**与改动直接相关的局部/单文件测试**来核实你的判断（不要在审核过程中运行全量 `npm run check`、`npm run check:full`、`npm test`、`npm run test:full`、全量 `npm run web:test` 或 `npm run web:test:full`），临时文件请放在仓库之外。不要对本机正在运行的 Kanban 实例做写操作。仓库约定见根目录的 AGENTS.md。

报告请用中文，按严重程度排序；每条写明位置（文件与行号）、问题是什么、在什么情况下会出错或造成什么后果。最后说明你实际检查了哪些部分、哪些没有检查。
```

没有的需求材料就删掉对应行。修复复审时，在审核对象一行后补一句「这是对上一次审核之后修复改动的复审；`<fromCommit>` 之前的改动已另行审核过，需要时可以参照」；若有保留项纯事实清单，按普通材料列一行路径。
