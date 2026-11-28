# Claude Code 程序化投递「已送达却记为失败」与中断后门控不放行（2026-11-28，任务 7d52d）

## 现象

Kanban 向 Claude Code 会话做程序化投递后，Queue 和注入账本把投递记成失败，但消息其实已经送达、agent 也已处理。用户因此改为手动粘贴，结果产生了重复消息（ad16b 实际发生）。投递与确认此前主要在 Codex 上适配，Claude 这边没有跟上。

## 样本（只读核对 Queue、注入账本、hook 诊断日志与原生转录）

Claude 2.1.330 / 2.1.332，全部走 PTY。

| 投递方式 | 条数 | 原生转录实况 | Kanban 记录 | 原因 |
| --- | --- | --- | --- | --- |
| `--deliver-when-agent-idle` | 5 | 门控放行后 1.1–4.2s 送达 | `submit_confirmation_budget_exhausted`（放行后 +15–16s） | P1 |
| 启动参数（argv） | 3 | 送达 | `runtime_restarted_before_confirmation`（+5 分钟，其间并无重启） | P2 |
| 启动参数（argv） | 2 | 送达 | `submit_confirmation_budget_exhausted`（启动期间人工按键 / 弹出 AskUserQuestion 即判失败） | P3 |

合计 10 条，全部送达，被确认的为 0。按 Claude 自身语法解包后，正文与原文 trim 后逐字一致，没有截断或改写。

## 原因

- **P1 粘贴包装**：Claude ≥2.1.330 把 bracketed paste 写成 `\n\n<pasted_content id="hhhh">\n原文\n</pasted_content id="hhhh">\n`（二进制中的 `c_t` / `oWe`）。转录与 UserPromptSubmit hook 的 `prompt` 都带这层包装。id 是 4 位小写 hex，同一会话内固定。PTY 投递唯一的成功点拿未包装原文逐字比对，永远不成立。hook 候选又带着包装后的 SHA 顶替了程序化候选，于是卡片显示「已接受」，Queue 却记失败。自动续接、问题答复核验、交接汇报核验、统计、草稿用量、会话选择器预览也因此失效。
- **P2 基线吞掉首发**：观察器第一次读转录只建基线、不发事件，而 argv 首发此时已在转录里。5 分钟观察期到点后，又被误记为「重启前未确认」。
- **P3 按键 / 模态判失败**：中断结算把 argv 首发一起记为失败。但 argv 正文不在输入框里，按键碰不到它；模态出现反而说明 prompt 已被处理。
- **P4 回合中途输入**（潜在问题）：回合进行中提交的输入记为 `attachment.queued_command`，之后不补写 user 记录，活动解析器不认。
- **P5 中断不发 hook**：08:29 ExitPlanMode 进入 `plan_review`。09:12 用户拒绝并按 Esc，直到 09:27 都没有任何 hook。09:27:52 的第二次中断同样没有 hook，状态停在 `running`，直到 09:29:41 的 `Stop` 才放行。门控因此卡住，用户手动粘贴；Stop 之后队列又放出同一条消息，重复由此产生。

## 与 Codex 对照

Codex 的程序化投递走原生 `turn/start`，用协议接受证据确认；转录不包装，另有持久历史补证。Claude 缺四样东西：解包、基线补证、`queued_command` 识别、迟到改判。修复全部限定在 Claude（argv 基线补证同时适用于共用读取器的 OMP），Codex 路径不动。

## 修复（7d52d）

- 新增 `src/agent-session-history/claude-code-pasted-content-wrapper-unwrapping.ts`（逐行移植 `c_t` / `oWe`），在转录解析器的 Claude 分支与 `hooks-api.ts` 入口同时还原；比对统一为 CRLF→LF + trim。argv 首发按实际交给 agent 的正文（含图片路径）比对。
- 基线补证（只结算首发回执与卡片候选，不发边沿）；按键与模态不再结算 argv 首发；识别 `queued_command`。
- 迟到改判：观察期内的原生接受可把「可能已送达」的失败改判为送达，Queue 保留先前回执，账本以 `late_delivery_confirmation` 保留原失败。观察期到点按托管者区分「未取得接收证据」和「真实重启」。
- 表达：Queue 的未确认送达改用黄色说明，并按投递方式解释；徽标只有确定失败才显示红色。CLI 增加 `submission_may_have_started` / `next_action`；`message-cancel` 对可能已送达的失败报 `delivery_outcome_unconfirmed`。
- 人工补投去重：排队的程序化长消息（≥80 字符）发送前，与入队后未归属的人工输入做全文、子串、近似匹配，命中则不再发送。
- 中断：转录中断标记之后若没有 hook 或活动，就把回合交还用户（`hook` + `interrupted`），门控随即放行。
- Queue 投递记录不再只保留 24h：离开热文件的条目进入只追加历史（详见 `.plan/docs/queued-task-prompt-delivery-semantics.md` § 3）。

## 不在本次范围

- 探索图外部包 `agent-conversation-exploration-thread-graph` 的 `readUserMessageText` 仍不解包。只影响图面板、发现摘录与维护作业的摘录显示，应在上游修复后升级依赖。
- 历史数据不回写。
- `queued_command` 尚未并入历史页与草稿用量。
- 组件状态、warning 与报错的系统性长期留存由任务 9f9fb 盘点。
