# 需求追问后，要把哪些内容写进文档？

**评估结论（2026-12-19）**　不照搬视频里的文件名，也不把每次追问自动转成 ADR。具体项目是否引入该流程仍待决定。

## 查阅

matt · 2026-12-19 · 同一工作流的两类证据。

1. Matt Pocock，[mattpocock/skills: A complete AI Coding workflow, end-to-end，07:48–07:59](https://www.youtube.com/watch?v=M6mYodf0dJM&t=468s)。视频 M6mYodf0dJM 的英文自动字幕（en-orig）把提问澄清与保留项目上下文、决策联系起来。字幕提到了 context.md，不能据此确定文件大小写、屏幕内容或当前技能约定。
2. 仓库版本 349eb107 的 [grill-with-docs 入口](https://github.com/mattpocock/skills/blob/349eb107553f051004ac8fb48323ba4e0e804193/skills/engineering/grill-with-docs/SKILL.md) 组合追问与领域建模。后者写的是 [GLOSSARY.md 与按需创建](https://github.com/mattpocock/skills/blob/349eb107553f051004ac8fb48323ba4e0e804193/skills/engineering/domain-modeling/SKILL.md#L36-L40)，在 [Offer ADRs sparingly](https://github.com/mattpocock/skills/blob/349eb107553f051004ac8fb48323ba4e0e804193/skills/engineering/domain-modeling/SKILL.md#L66-L74) 要求同时考虑逆转成本、读者困惑与实际取舍。

## 为什么保留差异

视频用于理解动机，指定版本的文件用于判断该版本怎样操作。缺少录制时的提交，不能断定差异来自一次改名。本仓已有[功能术语及 ADR 入口](../../README.md)，再建并行词表会增加维护成本。若同一术语持续引发误解，再检查既有术语表的缺口。未实施或验证新流程。
