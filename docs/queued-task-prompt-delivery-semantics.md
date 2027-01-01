# 排队 Prompt 投递（Queued Task Prompt Delivery）语义说明

> 这份文档是**语义**的单一出处：状态机、触发、门控、失败路由、重启跨越。实现散在十来个文件里，
> 各文件头注只讲自己那一段，并反向引用这里。改动任何一条之前先读完本文——这套东西里好几条规则
> 单看一个函数是看不出必要性的，要推演跨时间的事件序列才看得出来。

## 1. 它是什么

用户在 agent 干活时，把「下一步要它做什么」排进该任务的队列；**agent 这一轮结束后**由运行时自动发出。
面板上看得见排了哪些、为什么还没发，随时可取消 / 重排 / 合并。

Queue 现在也展示 Kanban 经其他路径主动投递的任务消息，含即时注入、人工发送、快捷动作、初始提示、
问题答复及系统续接。**共同登记和展示不代表共同等待空闲**：只有 `after_agent_turn` 进入下述队列调度，
即时和启动消息仍按各自原有发送条件执行。通用登记见 §12。

它建在 RVF 自注入已经在用的那条链路之上：`src/trpc/task-chat-message-send-across-session-transports.ts`
（三 transport 统一发送出口）+ PTY 侧 `submitTaskChatInputWhenReady` 的就绪门控 / 让位 / 写后确认状态机。
**等待队列仍坐在发送出口之上**，统一登记层不让即时消息等待 FIFO，也不改终端自己的收敛预算。
跨仓契约 `terminal-delivery-interface-contract.md` 仍依赖
「一条 RVF 投递永不排在别人后面」这一保证。

## 2. 文件地图

| 层 | 文件 | 职责 |
| --- | --- | --- |
| 契约 | `src/core/api-contract.ts`（「排队 Prompt 投递」一节，位于推流 union 之前） | 条目 / 意图 / 投影 / 推流消息 / procedure I/O |
| 纯判据 | `src/core/queued-task-prompt-delivery-dispatch-eligibility.ts` | 8 道门控、停止边沿身份、轮次键、认领陈旧复核 |
| 纯判据 | `src/core/queued-task-prompt-delivery-outcome-routing.ts` | 回执 → 去向路由表 |
| 纯判据 | `src/core/queued-task-prompt-delivery-merge.ts` / `…-projection.ts` | 合并正文 / 推流投影 |
| 持久化 | `src/state/queued-task-prompt-delivery-store.ts` | durable 真相源、锁内读改写、四原子、盖章、收敛撂下的在途 |
| 活性 | `src/state/runtime-process-instance-heartbeat-registry.ts` | 本机 runtime 进程实例心跳 |
| 编排 | `src/server/queued-task-prompt-delivery-dispatcher.ts` | 出队引擎（三触发源、一轮一次、结算） |
| 编排 | `src/server/stale-queued-task-prompt-delivery-startup-sweep.ts` | 启动清扫 |
| 程序化 | `src/core/queued-programmatic-injection-ledger-receipt-mirroring.ts`（纯规则）、`src/state/mirror-queued-programmatic-injection-outcomes-into-injection-ledger.ts`（镜像 IO + 兜底对账）、`src/state/enqueue-agent-idle-gated-programmatic-injection-into-prompt-delivery-queue.ts`（程序化入队）、`src/trpc/agent-idle-gated-programmatic-task-chat-message-enqueue.ts`（runtime 入口 + 排队期间取消） | 见 § 11 |
| 接线 | `runtime-state-hub.ts`（观察器挂载点）/ `runtime-server.ts`（创建与启停）/ `runtime-api.ts` + `app-router.ts`（两条 procedure）/ `workspace-api.ts` + `commands/task.ts`（任务离开看板即丢弃） | |
| 前端 | `web-ui/src/stores/queued-task-prompt-delivery-projection-store.ts`（per-task store）、`hooks/use-queued-task-prompt-delivery-*`、`components/detail-panels/queued-task-prompt-delivery-queue-panel.tsx`、`runtime/queued-task-prompt-delivery-status-wording.ts` | |

## 3. 落点与生命周期

- `workspaces/<workspaceId>/queued-task-prompt-deliveries.json`，每 workspace 一份。
  不进 board.json（最热路径、正文易膨胀）、不进 sessions.json（崩溃即丢）、**不进注入账本**（跨仓契约的
  「唯一非终态必然有界收敛」对可以合法等几小时的排队意图不成立）。例外是 § 11 的程序化条目：它带调用方给的
  截止时刻，于是能在账本里**另有**一条有界收敛的回执。
- 键是**会话 id**：by-the-way 子会话有自己独立的队列。
- 正文**入队即冻结**：prompt library 条目可变，出队时才解析 = 用户排的是 A、agent 收到 B。来源条目只做溯源，
  sha 不符时 UI 标「library prompt has changed since」。
- 任务离开看板（浏览器整份 PUT 的差集 / CLI delete）即丢弃其队列——队列是待执行的机器动作，不是资产。
  移进 trash 列不算离开。
- 保质期 24h（绝对时刻 `expiresAt`）：过期转 `expired`，UI 明写「没发」，绝不静默发射。
- **长期留存**：热文件只放工作集——非终态条目与 24h 内的终态条目。终态条目因保留期满、超出上限、被
  Dismiss 或随任务离开看板而离开热文件时，在同一把队列锁内**先**追加进
  `queued-task-prompt-delivery-history/<encodeURIComponent(taskId)>.jsonl`（只追加，记 `archivedAt` 与
  `archiveReason`），**再**写热文件；归档写失败则整次写入失败、热文件不改。读取按 `queueEntryId` 去重、新到旧分页
  （`runtime.getTaskPromptDeliveryHistory`，不对来访实例开放）；Queue 面板「更早的投递记录」展开时才加载。
  归档暂不自动删除。
- 上限：per-task 20 条**非终态**、per-workspace 200 条**非终态**；裁剪只把终态条目移入历史，任一上限满时入队 / 重排都
  **显式拒绝**（响应带 `enqueueRefusedBecauseQueueCapacityIsExhausted`）。每次 mutation 先把过期条目收敛成
  `expired` 再判断，于是过期条目不占容量、可以 Dismiss。
- 条目记 `workspaceTaskId`（所属看板任务；by-the-way 子会话是它的主任务），主任务离开看板时子会话的队列一并丢弃。

## 4. 状态机

```
queued ──认领(锁内)──▶ claimed_for_dispatch ──写盘──▶ handed_to_transport ──send──▶ 回执
   ▲                         │                               │
   └──── 陈旧 / 被挡：释放 ──┘        可重试失败：回队首 ◀──────┤
                                     终态失败 → settled_failed ┤
                                     送达     → settled_delivered
                                     取消拦下 → cancelled
```

`claimed_for_dispatch → handed_to_transport` 的写盘**发生在 send 之前**，所以崩溃后可区分：
认领 = 一个字节都没写出去（安全释放）；交付 = 语义暧昧（绝不自动重投，落 `settled_failed` 交给人）。

## 5. 什么时候出队

三条触发源，缺一不可：

1. **停止边沿**（主路径）。停止边沿的身份是 `agentResponseGenerationStopped` 这个**冻结事件对象**的变化，
   **不是** `${incarnation}:${turnSequence}`——turnSequence 在回合**开始**时递增，停止那一刻不变。
   观察器挂在 `runtime-state-hub` 的 summary 汇聚点上，位于「0 客户端提前返回」**之前**：关掉浏览器标签页，
   队列照样排空。
2. **队列被改动之后立刻尝试一次**：覆盖「agent 已经闲着时排了一条」。
3. **60s 兜底 sweep**：阻塞条件自行解除却没有新边沿（PTY 单飞槽里那条 RVF 投递失败了没开新一轮），
   别的进程改了队列文件，以及**持续盖章屏障**（见 §8）。

**一轮至多交出一次**（进程内记账，按轮次键）：同一轮内不再出队，直到 agent 开始新的一轮。
没有它：① 可重试失败（人正在框里打字）会被 sweep 反复重投、一次次让位到超时、三次判死；
② 同步确认的 transport 确认之后 summary 翻成 generating 之前的空档里，第二条会被塞进同一轮。

被它挡住的条目 `dispatchBlockReason` 为 null（会话本身没有阻塞），投影另带
`waitsForNextAgentTurnAfterEarlierDeliveryAttempt: true`，界面据此说明要等 agent 再完成一轮。着急时先取消这条
再直接发送；不取消的话，新消息开启的下一轮结束后它仍会发出。上一条因输入争用等原因失败也算用掉本轮，
只有单条写前取消和监控离线退回会让位。

每次出队 = 队首 + 被 `deliverTogetherWithNextQueuedEntry` 链住的**连续**一串，正文以空行拼接、
**不插任何分隔标记**（agent 读到的每个字节都会被当成用户说的话）。默认没人开合并 ⇒ 一轮一条。

## 6. 门控（按序，返回最靠前的一条）

| # | 阻塞原因 | 说明 |
| --- | --- | --- |
| -1 | `queued_under_another_live_kanban_runtime_instance` | 条目由另一个此刻活着的实例托管：只有托管者发它（同机多实例共享 workspaces 根） |
| 0 | `awaiting_human_reconfirmation_after_runtime_restart` | 跨过了 runtime 重启且人还没在重启后看见过。**唯一不会自行解除**的一条，故排最前 |
| 1 | `agent_still_generating` | |
| 2 | `session_parked_awaiting_dispatched_background_work` | 必须单列：`submitTaskChatInputWhenReady` 一进门就 unpark |
| 3 | `agent_awaiting_modal_user_decision` | 集合在 `session-activity.ts` 的 `MODAL_USER_DECISION_TURN_KINDS`。**绝不含 `review`**——review 是目标态 |
| 4 | `session_not_live` / `waking_inactivity_reclaimed_agent_session` | 保持 queued 不判失败。队首是**程序化**条目、会话被看板**空闲回收且记录干净**时，dispatcher 唤醒一次再投递（见 §11「回收会话的唤醒」）；唤醒进行中或已唤醒待新活体时投影为 `waking_…` |
| 5 | `session_restoring_conversation` | 两态恢复守卫的**声明态**，**不看** 30 分钟兜底过期。`--continue` 恢复重放自己打出的 Stop hook 落在第二个状态上——只比第一个值 = 用户点开一张卡片就引爆队列。兜底过期是为「别永久吞掉 harness 唤醒通知」设的，对排队投递放行 = 用户没继续过对话、旧 prompt 半小时后自动发出。「人一继续就放行」要成立，解除侧也必须只看声明态：解除只走 `disarmRestorationContinuationGuard` 一个漏斗（真人 UserPromptSubmit / BeforeAgent、一键放行、Codex / Cursor 提交边沿），harness `<task-notification>` 不解除。该漏斗一度读带兜底的谓词，首个真人提交晚于启动 30 分钟的会话声明态永久残留、条目挡到过期。**程序化队首例外**：守卫处于 `restored_…_waiting_for_explicit_user_input` 时放行（`restoring_…` 仍挡）——程序化消息被 agent 接受即视为对话已继续，走同一解除漏斗；人排条目不变。依据：Claude Code 2.1.333 隔离实测，`--resume` / `--continue` 只发 SessionStart、不重放 Stop，上一活体遗留通知只写转录（`queueTranscriptOnly`）、不经 UserPromptSubmit（2026-12-01）。FIFO 不变：人排条目在队首被挡时，后面的程序化条目照旧等 |
| 6 | `another_programmatic_delivery_in_flight` | PTY 单飞槽被 RVF 占着。TOCTOU 残余由失败路由兜住 |
| 7 | `awaiting_first_agent_turn_end_after_restart_reconfirmation` | 跨过重启、人已确认，但确认之后 agent 还没停下过一次（停止事件的 `stoppedAt` 不晚于确认时刻）。用户要的是「确认后在**下一次** stop hook 注入」；排最后，让更具体的原因先显示 |

投递带 `source: "kanban_prompt_queue"`，于是 PTY 侧 `deferWhileUserTurn` 生效，是门控 3 之外的第二道保险。

Claude 的 Esc 中断（含拒绝 ExitPlanMode 等模态后中断）不发任何 hook。转录里出现中断标记
（`[Request interrupted by user]` / `[Request interrupted by user for tool use]`）且其后没有新的 hook 或有效活动时，
session manager 把 agent 回合或 question / plan_review / permission 模态交还用户（`reviewReason=hook` +
`userTurnKind=interrupted`，与 Kimi 的存活中断同一表示），门控 1 与 3 随之放行；人工在场防护照常生效，也不触发完成通知。
中断既不发 hook 也不广播 summary，所以人在这两种状态下按键时，session manager 会在约 1.5s 与 6s 后各请求一次转录读取
（只是唤醒，判据仍是标记）；观察器首次建基线时已在转录里的本代标记同样会处理。模态被交还后没有新的停止边沿，dispatcher
在观察到队首阻塞原因变为「无」时补一次出队尝试，「一轮至多交出一次」照旧。

## 7. 失败路由（`queued-task-prompt-delivery-outcome-routing.ts`）

- **可重试**（确定没进 agent → 回队首、等下一轮、预算 3 次）：`no_active_terminal_session`、
  `terminal_prompt_readiness_timeout`、`human_terminal_contention_timeout`、
  `terminal_input_box_contended_but_unstashable`、`agent_awaiting_user_decision_timeout`、
  `superseded_by_later_delivery`、`session_ended_before_delivery`，以及出口在受理之前就 `ok:false`。
- **终态失败**（可能已经送到 → `settled_failed`，重排由人决定）：`submit_confirmation_budget_exhausted`、
  `runtime_restarted_before_confirmation`、PTY 回执超过等待预算、未知原因。
- **取消**：`cancelled_before_delivery` → `cancelled`（不是失败）。
- 契约新增失败原因时，单测会因「落进兜底分支」而红——必须显式分档。
- **迟到改判**：`submit_confirmation_budget_exhausted` / `runtime_restarted_before_confirmation` 的条目，
  若在最后一次尝试后 5 分钟（`MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS`）内出现同代、同原生
  会话、正文严格相等且未被其他回执认领的原生接受输入，就经 `settleManagedTaskPromptDelivery` 的迟到路径改判为送达，
  保留 `previousUnconfirmed*`；有多条同样可能对应时保持未知。注入账本由镜像同步：`late_delivery_confirmation`
  保存原失败回执，这是账本「写一次即定」唯一被放宽之处，且只允许从这两种原因升级。
- **观察期到点的原因**：即时 / 启动消息的 5 分钟观察期到点时，托管者仍是本进程就记
  `submit_confirmation_budget_exhausted`（观察期内未取得接收证据）；只有真实跨重启才记
  `runtime_restarted_before_confirmation`。
- **人工补投去重**：程序化条目（`programmaticInjectionLedgerReceiptLink` 或
  `messageType=programmatic_injection`）且规范化正文 ≥80 字符，认领后、写入前用
  `matchPromptDraftAgainstSubmittedUserPrompt` 与入队之后同一会话里未被 Kanban 回执认领的原生输入比对（全文 /
  子串 / 近似，阈值共享不改）；命中就记为送达、附 `managedDelivery.matchedHumanNativeInput`（账本 detail 写明「已由
  人工输入送达、Kanban 未再次发送」），不再发送，可重新排队。人排条目、短消息、即时消息与要求独立原生回合的条目不参与。
  证据来自 session manager 的每会话内存环，重启后仅能匹配当前实例观察到的输入。已被 Kanban 回执认领的输入（含 Codex 协议
  确认的投递）以及与同会话其他 Kanban 投递全文相同的输入都不算人工补投。
- **观察期到点由托管者落定**：托管者是另一个仍在运行的实例时，本进程不替它落定，也不记「已重启」。

## 8. 重启跨越（restart-crossing）

以下确认规则适用于人工排队，程序消息见 § 11。看板重启后，聚焦任务时队列还在，Queue 页签柔和地闪 5 秒提醒
「重启前排的，确认一下还要不要」，然后在下一次 stop hook 注入。

- **启动清扫**先收敛撂下的在途（按**超期**判，与注入账本启动清扫同口径；启动时还年轻的由一次延迟复扫补判），
  再给「托管实例此刻不在心跳里」的非终态条目盖章并清掉上一次的人工确认、托管权转给做清扫的实例。
- **盖章是持续屏障，不是启动时的一次性动作**：崩溃（或整机快速重启）后旧心跳还在 2 分钟宽限期内时新实例就
  起来了，启动清扫会以为托管者还活着而跳过。所以 dispatcher 每次出队前（队首托管者不是本实例时）与每次 60s
  sweep 都重读心跳、给托管者已死的条目盖章并接管；托管者仍活着的条目由门控 -1 挡住。
- 确认之后还要等 agent **再停下一次**（门控 7）：确认那一刻 agent 往往停在重启前留下的停止事件上。
- 判据**不是**「条目比本进程老」：一台机器同时跑常驻实例 / dev:full / dogfood / 集成测试，共享 workspaces 根。
- **托管权会转移**，不是出身：不转移的话，任何启动时刻晚于上次盖章的并存实例都会再误标一次。
- 不按 workspace 发租约：那有 fail-unsafe 的洞（A 常驻持租约 → B 跳过 → B 续租 → A 真重启看到 B 的租约 →
  **漏掉一次真实重启**）。
- 心跳 `stop()` 必须先拦住未开始的续期、再等在途续期落地、最后才删文件——否则已退出的进程会在磁盘上「活」
  一个宽限期，真实重启被漏盖。
- 读不到心跳一律按「谁都不活」处理：多盖章 = 多让人确认一次（安全）；漏盖 = 重启后不提醒直接发（事故）。
- **「人看见了」= 闪了这一下**：详情视图挂载 ∧ 页面可见 ∧ Queue 页签**真的**呈现在视口里（有面积、没被藏、
  没被模态层盖住；窄屏横向溢出时先就近滚回来）∧ 有待确认条目 ⇒ 播 5 秒高亮**同时**发确认，并给屏幕阅读器一句
  aria-live 播报。没能呈现就不确认，每 2 秒与回到前台时再试。只在服务端确认成功后才算提醒过，失败 10 秒后重试。
  `prefers-reduced-motion` 下动画关掉、静态 ring 保留。

## 9. 前端

- 服务端给阻塞原因枚举，前端只做措辞映射（`queued-task-prompt-delivery-status-wording.ts`）。
- 推流是 workspace 级整份替换的**投影**（正文截断 200 字）；全文按需经读 procedure 拉。
- per-task 外部 store：看板卡「N queued」药丸与详情视图各自按 taskId 订阅，不穿 props 过两条 BoardCard 宿主链。
  store 记着当前 workspace，别的 workspace 的写入一律丢弃（taskId 是 board-local 短 id，会撞号）。
- 不做乐观更新：mutation 响应自带服务端锁内算好的整份投影；但服务端先推流后回响应，期间已有更新写入时丢弃
  这份响应（写入代数），不拿它回滚更新的推送。
- 合并开关在任一侧已在发送时禁用（服务端同样只改 `queued` 条目）：那一串在认领时就冻结了。

## 10. 明确不做（v1）

- images 与 mode 透传。
- 把 PTY 单飞槽改成 FIFO（会动代际语义、确认链提升时机与全部 teardown 点）。
- ~~让 RVF 用这条队列——必须先改跨仓契约~~ 已做，契约先行（2026-10-01），见 § 11。
- 点看板卡片的「N queued」药丸直接落到 Queue tab（药丸目前只是展示）。

## 11. 程序化排队投递（`kanban task message --deliver-when-agent-idle`）

> 跨仓契约：`terminal-delivery-interface-contract.md`
> § agent 空闲门控的排队投递。RVF 决策点边界标记要「agent 空闲时才粘贴」，否则标记在回合中途并入、决策点过时。

**一句话**：同一条 `kanban task message` 带 `--deliver-when-agent-idle --max-wait-for-agent-idle-ms <ms>`，消息先进本队列、
等 agent 空闲（§ 6 的门控）再交给终端投递；交出之后的一切与立即投递相同。回执是注入账本里那条同 key 的四态记录。

与人排的条目共用：durable 文件、§ 6 全部门控（park 恒算忙——RVF 需求 2 无需 flag）、三条触发源、一轮一条、
先来先发、托管门。刻意不同的几处：

| | 人排的 | 程序化 |
| --- | --- | --- |
| 回执 | 只在面板上 | 注入账本同 key 记录（跨仓契约），每条落定路径都镜像过去 |
| 交出后的可重试失败 | 回队首等下一轮（≤3 次） | **一次定终身**：终端回执即终态，不再回头等 agent |
| 保质期 | 24h | 调用方给的截止（≤24h），到点由精确定时器写盘收敛 ⇒ `agent_never_became_idle_before_queued_delivery_deadline` |
| 托管实例退出 | 盖章、等人确认（§ 8） | 仍在等空闲的沿用原截止和原 key，交给传输层后按写入证据处理 |
| 合并 | 可开关 | 永远独占一次投递（自身开关不许点亮，前一条的开关在它前面断开） |

**重启后继续等空闲**。独立托管的会话可以跨看板重启存活。只有确认旧托管者已退出才接管，心跳未知时等待复查。
未交给传输层的排队或认领保留原顺序和截止，过期照常失败。接管后核对任务代次、主会话绑定、会话代次和已知的
原生对话身份。目标已结束、换了对话、被搁置或 Stop 时写明失败原因。尚在接回的会话继续等，干净回收仍走既有唤醒资格检查。
同一队列保留原顺序，排在前面的人工消息仍须确认。空闲门放行后，写前复核失败按传输层回执落定，不能自动重投。
监控通知、改口通知、提问答复及侧会话回报仍须经过各自的资格检查，模态待答与草稿保护照常生效。

确定未过空闲门的终态失败返回 `submission_may_have_started: false`，核对目标和消息有效性后可以换新 key 重发。
已交给传输层而缺少回执的消息保留「可能已送达」，禁止自动重投。原生独立回合只有持久证据表明尚未提交时才可接续。
过门时间戳可能因镜像失败而缺失，不能仅凭它为空推断写入状态。等待中请用原 key 查询。

**账本镜像挂在哪**：store 唯一的持锁读-改-写（`updateWorkspaceQueuedTaskPromptDeliveriesUnderLock`）在每次写盘、
锁释放之后比较写前 / 写后两份快照（纯规则在 `queued-programmatic-injection-ledger-receipt-mirroring.ts`）：
落定 ⇒ 写终态；刚交出 ⇒ 写 `agent_idle_gate_passed_at`；非终态条目随任务被丢弃 ⇒ `session_ended_before_delivery`。
七条落定路径（出队结算 / Queue tab 取消 / `message-cancel` / 过期 / 托管实例死 / 撂下的在途 / 删任务）因此一处全覆盖。
镜像失败由出队引擎兜底 sweep 的对账补写（只认队列里的终态条目作证据）；证据也没了的（终态条目已被 Dismiss / 裁掉），
由账本侧的持续清扫在「截止 + 终端投递最坏预算」之后落 `runtime_restarted_before_confirmation`（见下「有界收敛」）。出队引擎拿到的真实终端回执随结算存进条目，镜像原样使用；其余路径按落定状态推
（取消 → `cancelled_before_delivery`，过期 → 截止失败，交给传输层后无回执的失败 → `runtime_restarted_before_confirmation`）。

**账本记录由 runtime 建**（`enqueueAgentIdleGatedProgrammaticTaskChatMessage`，一次调用里先建记录再入队）：CLI 若在两步
之间死掉，留下的 pending 没有队列条目、截止时刻也就没人收敛。同 key 重发一律只返回当前记录、**绝不重新入队**——
哪怕队列里已经找不到它的条目：「两段之间崩溃、一个字节没送」与「已送达但镜像丢了、终态条目又被裁掉」在这里分不清，
补排会让后者送两遍。账本持续清扫在上界之后优先核对持久队列，缺证时保留可能已送达。截止时刻只在首次建记录时定下。

**交出时用调用方的 key 与 source**：于是交出之后的 `message-cancel`（PTY 代际失效）与账本回写（发送出口的
`onDeliveryOutcome`）与立即投递逐字相同。还在等空闲时 `message-cancel` 打到 PTY 是无效的（单飞槽里没有它），
所以 runtime 的 `cancelTaskChatDelivery` 先在队列里撤下它。

**读回执只看 `terminal_delivery_status`**：账本记录上的 `status` 是遗留字段的镜像（`task-message-injection-ledger.ts`
的 `LEGACY_STATUS_MIRROR`），只为旧读者不炸。其中 `delivered_queued_behind_active_agent_turn` 镜像成 `status: "queued"`，
它是**终态**、意思是「已送达，写入时排在 agent 正在跑的回合之后」，**不是**「还在本队列里排队」。

**有界收敛**：账本启动清扫的「超期」对门控记录从 `max(状态时间戳, agent_idle_wait_deadline_at)` 起算——
否则并存的第二个 runtime 一启动，就把常驻实例上还在合法排队的记录写成不可纠正的假失败。上界因此是
「截止 + 终端投递最坏预算」。
账本清扫不止在启动时跑：`startStalePendingTaskMessageInjectionSweepsForRuntimeLifetime` 在 runtime 活着期间持续续排（按本轮最早
超期时刻排下一趟、最迟 60s 周期兜底，判据在契约上界外再留 5s 余量），所以「没人收敛的 pending」（两段之间崩溃、镜像证据丢失、
并存实例死掉）都在上界之后有界时间内落定，而不是等下一次重启。

**不保证**：门控放行到真正粘贴之间（TUI 就绪等待，通常毫秒到 1–3s）agent 被唤醒时，回执如实报
`delivered_queued_behind_active_agent_turn`。终端就绪判定沿用原有规则。RVF 侧的复工撤回仍须保留。

### 回收会话的唤醒（2026-12-01）

会话空闲 1h 被看板回收；之后到达的两条空闲投递消息卡在门控 4，用户点开卡片触发的自动续跑又把新活体
开局标成 needs_input（门控 3）并武装恢复守卫（门控 5），三道叠加，消息一直不出队。现在：

- **谁会被唤醒**：纯谓词 `resolveInactivityReclaimedAgentSessionWakeEligibility`（`session-activity.ts`）——回收记录属于
  当前活体、触发为 `response_generation_grace_period_expired`、根进程与后代确证退出且无残留、无失败原因、未停在
  模态待答（`MODAL_USER_DECISION_TURN_KINDS`，含 needs_input，与门控 3 同口径）。崩溃退出、park 兜底回收、回收失败一律不唤醒。
  绑定独立原生回合的条目（`requiredNativeIndependentUserTurnSessionId`）不唤醒：投递门要求原活体，唤醒注定白起一个进程。
- **谁去唤醒**：dispatcher 在门控 4 处判 `shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead`（只对程序化
  队首），先在条目上持久记一笔 `reclaimedAgentSessionWakeAttempts`（被回收活体 ID、时间、结果），再调 runtime 的共享入口
  `wakeInactivityReclaimedTaskSessionForProgrammaticMessageDelivery`。同一被回收活体只唤醒一次，每条至多两次，防止
  「唤醒 → 投不出 → 再被回收 → 再唤醒」循环；预算用完回到 `session_not_live`。持锁登记时复核条目仍在等发、未过期、
  仍是队首（锁外选出的候选可能已过期或被人排条目插队）。侧会话回报先核回报资格，不合格不唤醒。
- **任务层资格**：项目合并冻结、Done、搁置、换代、跨实例迁出围栏、显式 Stop（宿主与会话各查一次）、主会话接任暂停。
  closure 锁内核一次，进程真正启动前（`beforeAgentProcessLaunch`）再核一次——准备期间到达的 Stop 或结案会取消启动。
  不合格返回 `ineligible`，不投递，条目留在队列等截止；之后由用户打开卡片的自动续跑或接任启动拉起会话。
  只有确定性的拒绝记 `ineligible`，读盘等异常记 `failed` 并保留原文。
- **唤醒方式**复用回收后答案投递的续跑链路（内存启动请求 → durable 续跑 → 看板重建；ACP 在 Kanban 完整重启后同样走
  durable 续跑），成因一律为 `programmatic_task_message_delivery_wake`（带恢复效果：武装恢复守卫、Claude 孤儿通知拦截），
  启动来源记 `resume_reclaimed_task_session_for_programmatic_message_delivery`，不清自动重启熔断计数。新活体开局 review，
  门控 5 的程序化例外让它不等真人开口即可出队。
- **即时模式**（不带 `--deliver-when-agent-idle`）发往不在跑的会话时，`sendTaskChatMessage` 先调同一入口再照常投递；
  不合格时照旧如实失败。卡片已交接主会话（`mainTaskConversationSessionId`）且交接不处于暂停态时，发往协作会话或交接后
  主会话的消息沿用该分支一直以来的宽口径（不要求干净回收，只要不在跑、没停在模态待答）；其余情况要求干净回收。
  任务层资格两种口径相同。
- **跨实例认领导入、本机尚未首次启动的主会话**（2026-12-01）：它没有本代回收记录，按上面的判据永远不合格，
  认领后经 `task message` 发来的消息因此只能 `no_active_terminal_session`。现在调用方读卡后可经 `context` 声明这一情形
  （`isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch`：已激活认领或复制卡、`mainSessionContinuation` 为
  `native_resume`、主会话、无本机启动时间与运行代际、有同 agent 的原生身份），会话层判据随之放行；模态待答与任务层资格照旧。
  即时入口在 runtime-api 里读卡，dispatcher 经依赖 `isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch` 读卡：
  这类会话没有运行代际，也就没有「轮」（`buildAgentResponseGenerationStopEdgeDedupeKey` 为 null），所以在轮次检查之前单独
  判断；唤醒尝试的去重键改用 `peer-instance-claim-imported-native-session:<原生 ID>`（`resolveReclaimedAgentSessionWakeAttemptKey`）。
  首次启动后摘要换上运行代际，判据不再命中，之后按普通回收唤醒处理。即时模式的唤醒结果随响应的
  `programmaticMessageSessionWake` 回传，CLI 在投递失败时输出 `session_wake_outcome` 与 `next_action`。
- **暂存的孤儿通知**：恢复期间被拦下的上一活体 `<task-notification>` 随首个被接受的非通知输入（含程序化消息）作为
  「仅供参考」附带，不会因唤醒而丢失。局限：回收时 Claude 进程内已完成但未落盘的子 agent 结果随进程丢失，
  附带通知找不回这部分内容。


## 12. Kanban 主动投递统一登记与 Queue 观察面

`src/state/managed-task-prompt-delivery-coordinator.ts` 负责即时/启动消息的登记和结果；沿用本文件的 durable 落点与锁，不另建正文账本。旧文件名、Queue API 和注入账本四态保持兼容。

- 每条消息有稳定 `deliveryId`（兼容字段 `queueEntryId`），以及独立的 `messageType`、`sourceLabel`、`deliveryStrategy` 和 `terminalDeliveryReceipt`。缺少新字段的旧条目按原来源投影为 `after_agent_turn`，不回写或补造旧历史。
- `immediate` 与 `session_startup` 从登记到真实回执共用一条记录，不进入 idle 出队、重排或合并，不占等待队列的 20/200 容量。其终态历史独立保留 24h、每会话最多 20 条/每 workspace 最多 200 条；尚未确认的记录不会为了历史限额被裁掉。
- 三 transport 出口通过真实 runtime 显式启用登记；dispatcher 已拥有等待意图，继续使用原条目和真实回执，不在出队时复制一条“即时消息”。裸 transport/manager 测试默认不触碰用户持久存储。
- 快捷 Commit/Open PR 与显式发送评审意见都发完整消息，经服务端统一分派；“仅填入输入框”、原生键盘输入、shell 控制字节及无新消息的 resume 不构造消息记录。显示标签不写进控制后台让位的 `source`。
- deferred 首发及网络恢复消息在 paste 前登记；登记跨 await 后复核活体、原生身份、投递代际和人工输入。若已被人工输入或较新投递取代，真实取消且不写字节。首发登记失败保留原正文，最多三次自动尝试；写后不盲目重贴。
- argv 首发在 spawn 前登记，由本代原生接受漏斗按实际交给 agent 的正文（带图时含图片路径）匹配后确认；观察器首次建立转录基线时，本代启动之后已在转录里的输入也作为基线补证确认首发（不发布接受边沿）。人工按键或模态出现不会让 argv 首发判失败，进程退出时仍按「可能已送达」落定。ACP 首发在 `session/prompt` 前登记，使用协议接受证据。空 prompt 或单纯恢复不记为首发。
- Claude ≥2.1.330 的粘贴投递在转录与 UserPromptSubmit hook 里都带 `pasted_content` 包装；读取 Claude 用户正文一律经 `claude-code-pasted-content-wrapper-unwrapping.ts` 还原（转录解析器与 hook 入口同口径），否则正文比对永远失败。回合进行中提交的输入记为 `attachment.queued_command`，同样是接受证据，按「排在当前回合之后送达」结算。
- 异步回执写盘失败最多重试三次，期间不把已发送的业务操作反报成失败。60s sweep 与首屏读取还会核对注入账本，要求宿主任务/key/目标会话/正文 hash 同时匹配。缺证据至观察预算结束则显示“未确认送达”，不重发；迟到的真实回执可补证，并保留先前未知回执与原因。
- Queue 将等待条目和即时在途条目分开排列，终态按最近结果展示，提供类型筛选与全文读取。取消只提供给实际支持的通道；queued 计数只数等待策略，已送达但在 agent 内等待处理的终态不会冒充仍在 Kanban 排队。

真实运行实例的 agent/harness 接受兼容性留待部署后自然使用核验。

## 13. 消息作者、投递方式与原生回执

Queue 的即时、启动、人工排队和程序排队条目都可以有独立的 `provenance`。一份原文对应一个投递 ID，归档沿用原条目。读取时由会话索引把证据与原生转录关联。索引可以重建，读取不会改写旧消息或触发补发。

| 事实 | 依据 | 用途 |
| --- | --- | --- |
| 作者 | 服务端核实的浏览器输入、Agent 身份、运行时生成记录、建卡时的题面指纹 | 区分真人、Agent、程序、混合及未知 |
| 发起者 | 受管请求身份或内部操作 | 解释用户点按钮、重排和运行时代投 |
| 投递方式与用途 | 即时、等待回合、启动、原生会话及已有消息类型 | 解释排队和协议行为 |
| 来源 | 可核实的项目、卡片代次、会话，跨实例时保留设备和转述标记 | 回溯协作关系 |
| 原生接受 | 已确认的会话身份与事件，或 Codex 的回合和输入项 | 绑定原生输入与投递，核验迟到的回执 |

只有服务端可以写这些字段。请求中的 `source` 继续控制投递让位，`sourceLabel` 供显示。正文中自称用户、跨机声明或排队时点击确认都不能单独提供授权。声明无法核实、同文冲突、身份切换或旧资料缺证时保留未知。建卡题面与运行时前言分开核对。多条合并共用原生回执，按发送顺序保留每条 ID 和在实发文本中的 UTF-16 区间。

回读先核对项目、任务代次、会话和原生身份，再按以下顺序判断。

1. 原生事件优先。Codex 的正文 ID 和 `item_completed` 的接受 ID 可以不同。只关联同线程、同文的相邻信封，接受事件可晚至一秒。有回合键时每个信封都须与接受回合一致。冲突、重复认领、历史父段均不能借用当前事件。
2. 某些通道仅回报成功。只有同一原生会话、确认送达、实发文本及投递时间窗唯一命中，才会恢复经服务端核实的真人作者。历史 `human_message` 可能来自缺省值，单靠这个字段无法确认作者。Antigravity 的首个步骤序号可被重用，须同时核对首发状态和时间。
3. 无匹配的原生输入需有输入事件证据且处于投递登记覆盖期内。旧机器标记可帮助排除误收，不能认证真人。登记不可读、归档超过单会话一万条的读取范围或证据冲突时，保留正文并收紧可信归因。

模型只看与理解有关的提示。普通本机 Agent 来信使用 `[Agent · abc12]`，自动生成的自由文本使用 `[Programmatic]`。跨实例沿用已有来源行。原生用户输入、斜杠命令和专用协议保持原样。混合投递按段投影，已有来源标识后用 `[Human]` 或 `[Unknown]` 划清下一段的作者。回执、幂等键、重试记录和证据细节留在看板。来源行随投递冻结，核对注入意图时用原文摘要，核对原生接受时用实发内容。选择是否发送一条通知仍由原投递策略负责。

历史阅读、意图提取、任务检索、交接和独立分析共享来源判断。DSCC 的程序化输入通道保留非真人上下文，来源详情以看板元数据为准。原话和决定仍执行引文、片段、权限与版本核验。参见[轨迹导出](task-conversation-transcript-document-reader.md#带来源的轨迹导出)和[原话与决定](user-utterances-and-decision-ledger.md#原话)。
