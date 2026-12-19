# 长资料怎样按问题复用？

**采纳范围（2026-12-19）**　本仓工程实践检索采用短目录、主题记录和按需补证。只用于这套资料的组织方式。

## 查阅与评估

hermes · 2026-12-19 · [Skills System，86bb2be5，第 148–184 行](https://github.com/NousResearch/hermes-agent/blob/86bb2be5d0504ef751e4ce35534aedd2733c62ab/apps/docs/content/en/user-guide/features/skills.md#L148-L184)。

- Large sources become knowledge-base skills 介绍用小入口指向主题资料，将同主题新证据合并回已有条目。
- Progressive Disclosure 区分发现技能、展开说明、再读相关文件。与本仓[上下文管理原则](../../agent-context-management.md)一致，适合大多数时候只关心一个问题的查询。

首版把记录放在公开文档目录，便于人和 Agent 共用。工具专属提取步骤留在技能内。没有引入 Hermes 的学习命令、存储或读取工具。跨主题复用同一证据时链接到原记录，避免多处修订。

## 落地

由 [engineering-practice-lookup](../../../.codex/skills/engineering-practice-lookup/SKILL.md) 的「工程实践检索」进入[问题目录](../README.md)，按需读一条主题记录。缺材料才展开[提取指南](../../../.codex/skills/engineering-practice-lookup/references/extraction.md)。这是本套文档与技能的采用决定，不涉及运行时代码。

## 验证

2026-12-19，两次独立只读试查，仅提供本地材料。按 React 副作用问题查到 [05:53 的限制及例外](react-effects.md)，按技能名反查回到本记录。另一次查到[需求追问的字幕与文件约定差异](design-interview.md)，并识别只有站点介绍时不能采信为转录。均未重新下载材料。

首次用「符号链接」未直接命中问题目录，换「软链」找到 Orca，已补同义词。结果只覆盖这些样例，尚无长期耗时或上下文用量的对照测量。
