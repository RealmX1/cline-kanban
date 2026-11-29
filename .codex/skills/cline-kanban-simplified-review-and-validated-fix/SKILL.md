---
name: cline-kanban-simplified-review-and-validated-fix
description: 任务实现收尾时运行简化 RVF。默认并行派三位独立审核者，待本轮结果齐全后再汇总，由主 agent 核实、修复并归档。用于宣告完成或进入 review 之前，跳过纯调查、只出方案和 trivial 改动。
---

# 简化 RVF：独立审核 → 整合 → 核实并修复

简化 RVF 包含独立审核、核实、修复三个步骤。主 agent 负责核实与修复，可派 subagent 协助。Kanban 提供会话与记录，审核编排由 agent 完成。

## 何时用

- 任务的实现完成后，在宣告完成、进入 review、注册部署后验证之前。修复改变了可观察行为、而部署后验证已注册时，按 `cline-kanban-post-deploy-verification-authoring` 的 reconcile 模式更新。
- 已在进行的任务：下一次实现收尾时用。已经收尾但还没交给用户验收的工作，补跑一轮。
- 跳过：纯调查、只出方案、纯文档或 trivial 改动（一两行且无行为变化）。跳过时在汇报里用一句话说明原因。
- 用户当次另有指定（审核者、模型、effort、范围、是否跑）时，以用户的说法为准。

## 1. 准备材料

- **审核对象**：本任务相对 base 的全部改动，已提交加未提交。之前已审过一轮的，只审那一轮之后的新改动，旧改动可供参照。
- **需求材料**：本任务 Initial Prompt 原文（`task get-current-task` 读出后存成文件）；上一轮之后用户的答复与要求，摘原文存成文件（没有就不放）。
- 材料先放会话临时目录，结束时一起归档。

## 2. 并行派独立审核者

- 默认启动三个独立审核会话。可行时至少两位审核者来自两个不同于主 agent 的 harness。同 harness 的第三位使用独立执行、新上下文和同一份审核材料，主 agent 自审不计入三位。
- 候选 harness 为 Claude Code、Kimi Code、Antigravity CLI 和 Codex。当前 Claude Code 额度已耗尽，跳过该候选，确认额度恢复后再纳入。已知缺额度、登录或模型访问权限的候选直接记为不可用。
- 同样满足 harness 多样性时，优先派 Gemini 4 Neon 和 GPT-6.2 Sol 做深度审查，用 Kimi K3.1 Pro 补充独立视角。所有发现都按证据核实。当前默认组合为 Antigravity、Codex 和 Kimi。

审核 prompt 的原则，用户原话：「不应过度复杂，不应过度限定，不应带有预设引导」。

- **只给**：工作区路径、审核范围（git 命令）、需求材料路径、边界、报告格式。直接用文末模板。
- **不给**：主 agent 自己的结论、猜测、担心的地方，或「重点看 X」之类的引导。
- **边界**：用户原话「不要求完全只读，但是修改工作确实不是他们负责的」。审核者只报告：不改源码、不暂存、不提交；可以跑命令与测试，临时文件放仓库外；不对正在运行的 Kanban 实例做写操作；遵守 AGENTS.md（例如关系账本隔离）。

在同一轮并行启动并确认实际模型。以下命令在任务工作树执行，提示和报告文件位于工作树外。

| 审核者 | 启动方式 |
| --- | --- |
| Antigravity · Gemini 4 Neon · Extra High | `agy --model gemini-4-neon-xhigh --effort xhigh --mode plan -p "$(cat "$prompt_file")" < /dev/null > "$report_file"` |
| Codex · GPT-6.2 Sol · Extra High | `codex exec -m gpt-6.2-sol -c 'model_reasoning_effort="xhigh"' -s workspace-write -o "$report_file" "$(cat "$prompt_file")" < /dev/null`。可使用能显式设置 `gpt-6.2-sol` 与 `xhigh` 的新上下文 Codex subagent。 |
| Kimi Code · Kimi K3.1 Pro | `kimi --agent-file "$kimi_reviewer_profile" -p "$(cat "$prompt_file")" < /dev/null > "$report_file"`。沿用启动环境 `config.toml` 的 `default_model`，当前 `kimi-code/k3.1-pro` 指向 `k3.1-pro`。 |
| Claude Code · Opus 5.5 · High | `claude -p --model claude-opus-5-5 --effort high --permission-mode "$permission_mode" "$(cat "$prompt_file")" < /dev/null > "$report_file"`。仅在额度可用时启动，权限档沿用本任务设置。 |

- Kimi 的无头模式使用自动权限。使用 [Kimi 审核者配置](references/kimi-reviewer.md) 作为 `$kimi_reviewer_profile`，将工具限制在源码读取和搜索。由主 agent 先保存工作树外的 Git 状态、提交和完整 diff，未跟踪源码一同提供，并把文件路径放进 Kimi 的审核提示。
- CLI 报告、stderr 和退出结果分别保存，并记录审核者的原生会话 ID、实际模型、从启动到返回的耗时及续接或重派次数。使用 JSON 输出时核对报告完成状态。CLI 退出为零但没有有效报告时，按交付中断处理。
- 如果 Antigravity 的无头权限阻止读取，保留权限档，优先续接原会话，用 `--input-format stream-json --output-format stream-json` 将审核材料直接作为输入，也可使用经授权的只读会话。确认模型看到了完整改动，报告里标记任何未覆盖内容。
- 启动命令、外层监督和等待逻辑均默认不设审核执行时限。活会话继续运行，主 agent 等待并检查进度。用户当次明确指定时限或要求停止时按其指示执行。
- 进程退出、连接中断或报告未交付时，先核验会话和退出事实，再用原 harness 的原生会话 ID 续接，保留既有上下文、审核材料、模型及权限。状态未知时先查询进程和会话。确证原生会话无法续接后，才重派一次或换一个可用候选。额度、登录或模型权限不可用的席位记为不可用，并在汇报里说明。
- 保留各 reviewer 现有速度设置。若多轮同类审核显示 Codex 或 Kimi 持续拖慢整轮，再评估 Sol 的 Ultrafast 或 `kimi-code/k3.1-pro-highspeed`，对比耗时与额外额度。

## 3. 整合

- 等本轮每一席都已返回完整报告，或已有证据确认该席不可用、无法交付或按用户要求停止，再开始读取和汇总报告。等待期间检查进度、收集完成回执和接续中断的会话。各席独立工作，主 agent 汇总时保留各自报告。
- 主 agent 去重合并：每条编号，标明来自哪位审核者（附原文位置）、严重程度和初步判断。
- 整合时不丢弃任何发现。认为不成立的也列出来，到核实阶段再给理由。

## 4. 核实并修复

- **先核实再修**：逐条复现、读代码或先写一个会失败的测试，判定成立、部分成立或不成立。不成立的写明依据。
- **谁来做**：主 agent 自己做，或按组派 subagent。核实用的 subagent 要同时拿到审核原文和整合稿。并行修改时先划清文件归属，不让两个 subagent 改同一个文件。
- **测试**：修复附测试；先跑与改动相关的测试，收尾跑全套（`npm run check`、`npm run web:typecheck`、`npm run web:test`）。guarded 测试运行期间不改工作区。
- 核实中发现的新问题一并处理，并在汇报里单列。
- **上报**：涉及范围、取舍、偏离原需求的问题不自己拍板，带回给用户（用户原话「在有必要性的情况下，Elevate 给我」）。
- 默认不再跑第二轮审核。修复大到改变了设计时，问用户要不要再审一轮。

## 5. 收尾与归档

- 提交与同步本机 `main` 按本任务的实际授权执行。
- **归档**：审核 prompt、各位审核者的原文及执行结果、整合稿、核实结论与修复清单、给用户的汇报，放本机持久目录 `~/.local/share/cline-kanban/task-archives/<taskId>-<简述>/rvf-<日期>/`。原文里有本机绝对路径，不入仓库；仓库里需要留记录时，写去掉本机路径的摘要。
- **汇报**：发现几条、成立几条、修了什么、哪些没修及原因、待用户决定的事项、归档位置。

## 审核 prompt 模板

```
请独立审核一项工作，并报告你发现的问题。

- 仓库：<工作区绝对路径>（一个 git worktree）。
- 审核对象：<base> 之后的全部改动，包括已提交的（`git log <base>..HEAD`、`git diff <base> HEAD`）和工作区里尚未提交的（`git status`、`git diff HEAD`）。
- 这项工作的原始需求：
  - <路径>：Kanban 任务 <taskId>（项目 <主仓库路径>）的 Initial Prompt 原文。
  - <路径>：之后用户的答复与要求（原文摘录）。

你负责审核并把发现反馈回来；修复不由你负责，请不要修改这个 worktree 里的源码，也不要暂存或提交。需要时可以运行命令和测试来核实你的判断，临时文件请放在仓库之外。不要对本机正在运行的 Kanban 实例做写操作。仓库约定见根目录的 AGENTS.md。

报告请按严重程度排序；每条写明位置（文件与行号）、问题是什么、在什么情况下会出错或造成什么后果。最后说明你实际检查了哪些部分、哪些没有检查。
```

没有后续答复时删掉需求材料的第二行；只审新改动时，在审核对象一行后补一句「`<base>` 之前的改动已另行审核过，需要时可以参照」。
