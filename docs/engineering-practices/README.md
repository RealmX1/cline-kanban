# 工程实践检索与采用记录

从问题选一行。要比较作者或项目，先看[六组起始来源及适用边界](sources.md)。需要 Agent 协助时调用 [$engineering-practice-lookup](../../.codex/skills/engineering-practice-lookup/SKILL.md)，例如「查一下为什么限制 React 副作用，给出原始时间段和本仓的决定」。

## 按问题找

| 问题与查找词 | 来源短名 | 从哪里开始 |
| --- | --- | --- |
| 长文档如何按需加载、复用笔记并避免重复？技能、索引、上下文 | hermes | [分层检索的依据、实际用法和验证](records/lookup.md) |
| React 的副作用放哪层？useEffect、订阅、清理、Dune | lauren · aie | [演讲时间码与本仓的适用边界](records/react-effects.md) |
| 需求追问后哪些决定值得留下？grill-with-docs、术语、ADR | matt | [普通 YouTube 字幕与版本化技能的差别](records/design-interview.md) |
| 怎样判断修复是否对症？复现、假设、回归 | lauren | [pstack](sources.md#lauren--lauren-tan) 的 Bug fix，第 1–4 步 |
| 队列已提交是否等于 Agent 已接收？交接、投递、唤醒 | openrig | [Workflow Runtime](sources.md#openrig--openrig) 的 Projection, waiting, and concurrency |
| 清理工作树会影响主仓吗？worktree、符号链接、软链、共享依赖 | orca | [Worktrees](sources.md#orca--orca) 的 Shared directories & gitignored files |

## 反查

从仓库根搜索。用来源短名或视频 ID 找相关问题，用文件名、符号、ADR 编号或提交号找落点。只问已实施的实践时，检查记录中的「落地」和「验证」，排除仅作对照的现有代码。仅有清单指针的行没有本仓采用记录，查无记录时结论为未知。

```sh
rg -n 'lauren|O_zcc6Xl12g' docs/engineering-practices
rg -n 'engineering-practice-lookup|use-runtime-state-stream' docs/engineering-practices/records
```

## 怎样补一条

同一问题沿用同一份记录，文件名用稳定的英文短名。可先在表中加一行指向现有出处，有具体论点或决策时再建 `records/<问题>.md` 并回链。来源可多选，不同做法分别下结论。复查时追加日期和变更依据，标出替代关系，保留被否决、撤回或失效的理由。采用状态只在记录内维护。

| 记录项 | 写到什么程度 |
| --- | --- |
| 问题与查阅 | 本仓要解决的具体问题。每条证据列来源短名、核对日期、原始链接、版本与章节或视频 ID 与起止时间、材料类型、能支持的最小主张。缺失项和待核实内容分开写。 |
| 评估 | 对照本仓约束、反例、成本和替代方案，说明借哪部分。待评估、暂缓或不采纳时保留理由和重看条件。 |
| 采纳 | 有决定才写，给日期、决定依据、范围和例外。需要正式决定的可链接 [ADR](../adr/)，不能从相似代码倒推来源。 |
| 落地 | 指向真实文件与符号、提交或测试，注明覆盖范围和未完成部分。决策存在时实现仍可能待办。 |
| 验证 | 记日期、方法、对象、预期与实测、失败或未知。声称改善需有可比的基线，能定位原文只证明可查。 |

记录到证据能支持的阶段即可。维护清单的边界见[扩充规则](sources.md#扩充)，补取材料时看[提取指南](../../.codex/skills/engineering-practice-lookup/references/extraction.md)。
