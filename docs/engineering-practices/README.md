# 工程实践检索与采用记录

从问题选一行。要比较作者或项目，先看[参考来源及适用边界](sources.md)。需要 Agent 协助时调用 [$engineering-practice-lookup](../../.codex/skills/engineering-practice-lookup/SKILL.md)，例如「查一下为什么限制 React 副作用，给出原始时间段和本仓的决定」。

## 按问题找

| 问题与查找词 | 来源短名 | 从哪里开始 |
| --- | --- | --- |
| 长文档如何按需加载、复用笔记并避免重复？技能、索引、上下文 | hermes | [分层检索的依据、实际用法和验证](records/lookup.md) |
| React 的副作用放哪层？useEffect、订阅、清理、Dune | lauren · aie | [演讲时间码与本仓的适用边界](records/react-effects.md) |
| 需求追问后哪些决定值得留下？grill-with-docs、术语、ADR | matt | [普通 YouTube 字幕与版本化技能的差别](records/design-interview.md) |
| 怎样判断修复是否对症？复现、假设、回归 | lauren | [pstack](sources.md#lauren--lauren-tan) 的 Bug fix，第 1–4 步 |
| 队列已提交是否等于 Agent 已接收？交接、投递、唤醒 | openrig | [Workflow Runtime](sources.md#openrig--openrig) 的 Projection, waiting, and concurrency |
| 清理工作树会影响主仓吗？worktree、符号链接、软链、共享依赖 | orca | [Worktrees](sources.md#orca--orca) 的 Shared directories & gitignored files |
| 怎样避免 Agent 用 LLM 轮次低效手动轮询？轮询、polling、等待、sleep、watchdog、schedule、watcher | hermes · openrig · matt · orca · lauren · anthropic | [程序化等待三层选型与退出条件](records/avoid-llm-polling.md) |

## 反查与补充

在仓库根用来源短名、视频 ID、文件名或符号反查。查不到记录时，采用情况未知。

```sh
rg -n 'lauren|O_zcc6Xl12g|use-runtime-state-stream' docs/engineering-practices
```

- **日常查阅无需建档。** 值得复用的出处可补在表中，保留文档版本与章节或视频 ID 与时间段。新来源和重要扩展先按[清单规则](sources.md#扩充)给用户过目。
- **重要取舍才留记录。** 优先链接已有 ADR 或复盘。需要单独说明时，在 `records/` 下按问题新建或更新一份短文，写清日期、出处、评估理由与决定范围。暂缓或不采纳时留下理由即可。
- **有证据再补结果。** 采纳后有实际改动再链接文件或提交，验证后补方法、实测和局限。保留改变判断的依据，声称改善要有对照。
