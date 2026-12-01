> 历史归档：RVF 专属自动编排已退役。下文描述当时的实现与事故证据，命令和恢复步骤不再适用于当前版本；当前只读接口见 `../task-rvf-history-query.md`。

# RVF 收尾指令确认超时后的原生接受补证

此入口恢复已经发生、后来才取得可信证据的收尾接受事实。补证入口本身不改变首次确认预算；后续新增的[压缩感知确认策略](codex-rvf-closeout-compaction-aware-confirmation.md)独立处理新会话的首次过早超时。原失败账本继续保留；成功补证不代表 land、base 同步或部署已经完成。 本入口不把所有首次确认超时都归于压缩。

## 已接受的原生请求恢复 Land 认领（任务 e6881）

显式补证与后台扫描共同支持 `submit_confirmation_budget_exhausted` 和 `codex_native_prompt_delivery_unconfirmed`。receipt 仍为 `rvf-late-native-closeout-prompt-acceptance-recovery/v1`；`originalDeliveryFailure` 保留原失败码、时间、消息标识及幂等键，旧 receipt 继续有效。原终态不改写为送达成功。

原生请求未确认这一类还必须关联原发送 client ID：优先核验 `codex_native_prompt_delivery_operation` 的 workspace、会话、目录、正文摘要和实际发送意图；operation 缺失时，使用绑定相同 task/token/run/handoff/幂等键的 `nativeCompactionAwareConfirmation`。原生 item ID 可由服务端重新分配，此时必须由同次提交响应返回的非前驱回合建立关联。压缩 hook 的回合、缓存 `native_accepted`、历史接受缓存及 `currentExecutionQualification` 均不能独立放行；矛盾返回 `native_submission_binding_mismatch`，缺发送身份返回 `native_submission_identity_not_proven`，保持 unknown 并等待证据恢复。

精确正文、唯一原生消息、事件时 Skill 引用与展开、本代完整活动分支仍须全部通过。只有历史证据且进程已退出时，可在原 Stop、身份和输入门禁下有界恢复同一原生会话，使用空 prompt 和 `priorAgentConversationResumption`（旧字段 `resumePriorAgentConversationWithoutResendingPrompt=true` 仍在契约边界归一化为成因 `legacy_resume_without_resending_prompt`）；这一步不签发 receipt、不 fork、不 rewind。存活进程端点暂不可用时保持等待，端点恢复后才完整重验。

`automaticRecoveryProgress` 持久保存核验、历史接受观察及同会话恢复的独立预算：同证据失败或启动尝试最多三次、间隔至少 15 秒，service 重建不刷新。严格历史接受观察成功后清空该观察的失败计数，待答或排队门禁解除后自动重新核验。接受核验指纹包含原发送身份与失败快照、转录、handoff、端点代际及历史 Skill 材料可用性；启动预算使用独立指纹，忽略自身启动产生的代际、startedAt、端点、转录增长及实际展开快照，保留原绑定、失败快照、handoff、启动配置及历史 Skill 材料等外部恢复条件。控制面失败耗尽后每 60 秒只探测原端点及失败的历史分页能力；能力从不可用恢复后建立新的能力证据代际，再重开完整核验。不会因扫描次数或机器重启重发原正文。

补证和认领在同一记录操作锁下单飞；异步核验后、写入前再次检查 Stop、会话绑定、锁归属、接管状态及原失败快照。稳定接管之前的历史接受事实可以补记，但不授予旧路线执行权。认领沿原 receipt 重验流程消费，只有 `claimed` 才可写入；同代重放返回同一认领，新代不能超时抢占。Land 实际完成前 base 保持 waiting。输入框未确认空闲仍独立阻止受控续验。

`f2e33` 对应的已核验历史样本为 token `241b180f6afa9e54`、run `rvf-review-start-241b180f6afa9e54`、handoff SHA256 `467946f9dee75871eab1fab4d7d04acb37d98f80dcab6e0d9fc401a7533abbd4`。恢复条件是修复版本已生效、严格补证通过、当前执行门禁满足且 Land 认领实际返回 `claimed`；本修复不改写其真实账本，不代替其提交、同步或部署。持久报告位于 `~/.cline/kanban/task-cross-task-handoff-artifacts/e6881/rvf-native-prompt-acceptance-land-stage-claim-recovery/`。

## 自动补证（任务 b1b63）

运行时自动扫描、外部状态查询及 completed 阶段报告现在复用同一个严格补证内核。原确认预算耗尽、inspect 续验等待与已确认后的必要恢复分别进入对应候选；显式停止、失效绑定、结案或主会话交接均不绕过。内部操作读取状态时只返回快照，避免递归等待自己持有的 workspace 队列。

相同原生身份、端点和转录证据至多尝试三次，未知结果退避 15 秒；预算持久化，服务重建不刷新。相关证据改变后才启动新一轮核验；历史快照文件和已绑定 Git 对象重新可用也属于可检测的变化。规范 Land 验收、续验入队和同会话启动各有持久预算，稳定条件下最多三次、间隔至少 15 秒，失败不会每次扫描都重新获得尝试。每次核验按原工作单元、token、run 和 handoff 绑定单飞，原始失败账本保持不变，历史补证不重投正文；安全续验使用单独的尝试记录，不改原幂等键与失败终态。机器可读结果记录在 `rvf-late-native-closeout-prompt-acceptance-automatic-recovery` 诊断通道。

`5de70` 样本还包含中断后开启新回合的事实，不能将整个间隔叙述为首次提交持续压缩。补证凭据记录实际被接受的消息和回合，不把后续同正文提交改写成首次回执成功。自动补证只恢复收尾资格，完成报告仍逐项验证实际 land/base 证据。

## 原生 Skill 附件的严格兼容（任务 ab582）

Codex 的真实收尾消息可为 `text + skill{name,path}`。模型侧 `response_item/user` 的正文仍是原始文本，规范 `item_completed.UserMessage` 和活动分支的 `userMessage` 则保留 Skill 引用；完整手册另以紧随该消息的 `<skill>` 原生展开记录出现。转录 reader 与活动分支必须同时处理这一结构，不能只改其中一处，也不能无条件过滤全部非文本内容。

补证按原顺序连接 `text/input_text`，用原投递 SHA256 找出唯一候选；未知附件的同正文消息仍参与重复检查。原生展开的 `internal_chat_message_metadata_passthrough.turn_id` 必须与目标回合一致，逐内容块 kind 必须为 `skills.selected_skill_instructions`，provenance 必须为 `skills`，且长度完整对应。wrapper 和相邻位置本身不能证明来源。

历史接受以事件时完整展开、精确名称/路径与正文显式引用核验，不再要求与今天的 catalog 或文件相同。迁移后已消失的路径不执行、不重新安装；路径别名需要事件绑定的快照证明，不能用今日 realpath 倒推过去。核验后重新读取转录，保留前缀和重复正文门禁，并核对本代完整活动分支和身份。

新投递尽力保存 `expected_installation` 快照；真实原生展开出现后另存 `accepted_native_expansion`。完整 UTF-8 内容保存在 workspace 内的 `rvf-closeout-skill-attachment-snapshots/<sha256>.json`，引用绑定 task/token/run/handoff/投递键。预期与实际分别留存，预期快照不证明实际接受；采集暂不可用时继续使用其他可信来源。投递前每个幂等键仅采集一次，另存绑定内容摘要的安装版本清单；仅在安装字节与固定 Git blob 完全一致时保存 commit 和相对路径，之后可用固定版本、同摘要安装缓存或可信原生展开恢复完整内容。实际展开观察按同证据三次、15 秒退避，重启不刷新；纯文本也保存空附件观察，避免反复扫描。v1 收据和原失败记录不改，附件证据追加到 `skillAttachmentEvidenceHistory`，dry-run 不写入快照、状态或备用证据诊断日志；实际快照暂不可写不会阻止已严格核验的补证，后台继续有界采集。

## 自动恢复闭环与独立结果验收

`automaticRecoveryProgress` 区分机器待验、真实待决、明确停止及已收口，记录原因、下一自动动作、证据指纹和重验预算。后台扫描与状态查询可补证；预算耗尽保留机器恢复条件，不创建人工问答。后台严格先核验既有结果，再补原接受，最后恢复控制面或准备续验。已知接受后进程退出也能恢复，不制造新的“接受未知”事实。相同原生会话自然退出时，在无 Stop、无续跑抑制、无输入争用且身份保持的情况下，可复用已有启动入口恢复该原生 ID，不重新 rewind 或 fork。

缺少原接受回执时，服务端可独立核验规范 `rvf-land-commit-result.json` 及其内容寻址不可变副本、封窗、candidate evidence、真实 commit 和绑定 run。成功记录 `verificationBasis=verified_stage_execution` 和规范产物摘要 `executionEvidenceSha256`，规范产物中的候选证据摘要须与实际文件一致，原接受仍保持未知。仅有 commit、Agent 自述或成功 JSON 报告不足以通过；base 阶段继续核验本地绑定 ref 和真实祖先关系。结果记录不等于授予后续执行权限。

各写入阶段先调用 `kanban task claim-rvf-automatic-closeout-execution-stage`，绑定原 task/token/run/handoff、stage 及可选 `deliveryAttemptId`。`claimed` 才能执行，`already_completed` 复用实际结果，`waiting/blocked` 不执行。认领持久化，不按超时接管；结果中附 `stageExecutionClaimId`。初始尝试须有已确认投递或可重新核验的严格补证；受控续验须确认新消息，必要时重新核验唯一活动分支及原生前缀。排队期间冻结工作区改变时持久标记 executionRequiresReadOnlyInspection，先只读补证，原投递文本保持不变。新代不能仅凭自述失败释放旧代认领；真实完成仍可通过独立结果验收收口。阶段必须在前台执行，不能把后台残留当作已结束。

历史证据仍不足时，系统确认当前主会话、完整分支无在途回合、输入框为空、无后台作业或未决认领、无用户限制后，最多追加一次 `promptDeliveryAttempts`。原投递键保持不变，新 `deliveryAttemptId` 与幂等键跨重启复用；`attempt_id` 仍表示目标会话。工作区与冻结状态相同时可接续剩余阶段，否则先只读检查既有结果；只有重新取得原接受证据或足够规范结果后才可认领。新消息接受不冒充旧投递接受，旧失败终态不被覆写。

用户限制报告 `blockedReasonKind=user_restriction`；可自动补齐的条件为 `machine_precondition`，真实矛盾为 `evidence_conflict`。未分类的旧 blocked 不授予重试许可。明确禁止或证据冲突即使报告为 failed 也阻止自动重做。提供投递尝试或认领标识时，幂等匹配包括这些标识，避免新认领被旧受阻报告的重放误吞；旧客户端不提供标识时保留原历史兼容。Stop 阻止新动作，相关阶段限制不影响其它可独立推进的工作。被取消的 base 阶段不标成功，不自动移入 Done。

## 已确认的间歇状态来源

2026-10-23 至 2026-10-24 的三个失败样本和一个成功样本均使用 Codex TUI `0.164.0`，Kanban 部署同为 `c4a2d1950d247c6c27bc37d1d069453085c7f8d9`。成功不能归因于本修复已经安装。

| 样本 | fork 前明确保留的原生记录数 | 最后一次请求 input tokens | 收尾回合中的压缩 | 创建到终端回执 | 回执后到精确正文记录 |
| --- | ---: | ---: | --- | --- | --- |
| `38fd3` | 504 | 227,396 | 无 | 5.555 秒，confirmed | 不适用 |
| `c4c82` | 896 | 394,943 | 有 | 16.419 秒，failed | 105.155 秒 |
| `1c6e4` | 1,090 | 385,898 | 有 | 17.034 秒，failed | 118.335 秒 |
| `46d51` | 994 | 427,071 | 有 | 16.372 秒，failed | 109.883 秒 |

本表的正文时间取原生 `response_item`；后续 `item_completed.UserMessage` 通常晚 1–2 毫秒。补证使用有 message ID、turn ID 的后者，凭据明确命名为 `nativeUserMessageRecordedAt`，不把它冒充最早接受时间。

祖先用量只读取 `history_base` 明确引用的字节与逻辑 ordinal 边界，按 `session_meta` 验证归属，递归处理分页；不用开审后的最新用量解释开审前状态。这四个前缀均无 `compacted`，最后一次模型均为 `gpt-6.1-sol`、报告的 context window 均为 475,000。`c4c82` 前缀最后一次 effort 是 `xhigh`，其恢复会话为 `max`；其余三个前缀为 `max`。

已证实的链条是：三个失败样本在失败回执前已进入原生 user turn，压缩完成后才出现精确正文。正常对照没有该次压缩，正文在确认窗口内出现。失败样本继承的请求用量更高，与压缩触发的条件差异相符；这不是同样前置状态下随机一成一败的证明。

[官方配置说明](https://learn.chatgpt.com/docs/config-file/config-reference)把 `model_auto_compact_token_limit` 定义为自动压缩阈值，未设置时使用模型默认值；`model_auto_compact_token_limit_scope` 可影响计算范围。历史转录没有保存这四次启动实际生效的阈值、scope，以及 fork 后包含最新指令的首次提交 token 估算。当前 config 或模型缓存不能补成历史事实。因此可以证明不同历史状态与不同压缩阶段，尚不能逐个证明触发阈值公式，或断言 38fd3 恰因某个确定阈值而免于压缩。

## 首次判定、事后恢复及剩余改进

故障样本所运行版本的 `TerminalSessionManager.runSubmitConfirmAttempt` 静态确认链没有 `ContextCompaction` 工作阶段分支。它核对仍属于原投递的代际与身份，读取 composer/启动状态，等待精确原生接受；正文不在 composer 且尚未到截止时间时继续排 tick，到截止时间仍无确认则以 `submit_confirmation_budget_exhausted` 结算。当时源码的确认链绝对预算为 CR 后 15 秒；观察到的创建至回执 16–17 秒还包含排队、就绪和摄入时间，不能反推为配置预算。

`task_started`、输出恢复和压缩活动都没有精确正文，不能替代 UserMessage 确认。活动 reader 虽然把 `contextCompaction` 分类为 `context_compaction`，确认链并未消费该工作阶段来暂停截止时间。回执结算后旧 pending receipt 不再关联迟到的原生消息；终端账本终态不可覆盖，自动协调器又跳过 `paused`，因而形成无法自行追认的状态。本修复补上显式追认及真实受阻结果登记。

生产进程的 stderr 在本次调查时连接 `/dev/ttys002`，未取得三个事发时点的持久逐 tick 日志或屏幕快照。因此，确认链可复现的截止分支、原生事件顺序已经明确；单一失败原因码不能独立证明每个样本恰走了哪个内部出口，更不能证明 CPU、人类输入或网络是耗时根因。

源头改进有必要，但应另以可信阶段观测为前提：在相同本代端点、native session、相关 turn 上观测真实压缩开始/结束；仅在该阶段暂停普通正文确认计时，另设有限的压缩等待预算，停止与身份变化立即撤销。仍须等精确正文，不能重 paste 或以 `task_started` 提前确认。若控制面只在压缩完成后才暴露 item，则该信号不足以预防首次超时；应先补开始事件能力和诊断，不能据此无条件扩大等待。首轮补证实现没有阶段感知；后续源头实现见上述独立 runbook，仍不改 Codex 的压缩阈值。

仍待观测：当时有效阈值/scope、首次提交 token 估算、三个生产样本的逐 tick 分支，以及压缩耗时中服务端、网络与宿主调度各占多少。后续隔离 Codex 0.164.0 探针已证明实时开始 hook 和相关 turn 在完成前可见，但不能补成历史生产现场的逐次观测。状态来源已缩小到可核验的原生阶段与确认窗口错位，精确触发公式仍为 unknown。

## 恢复命令

由消费者所属任务或协调者选择实际执行时机；先正常恢复同一 native session，使其拥有可信的本代控制端点。本命令不会启动、重启、resume、fork 或 rewind 原生会话。

```sh
kanban task reconcile-rvf-automatic-closeout-late-native-prompt-acceptance \
  --project-path <main checkout> --task-id <task> --decision-token <token> \
  --run-id <绑定 run ID> --handoff-sha256 <绑定 SHA256> --dry-run
```

`eligible` 表示本次只读核验通过，原记录仍暂停。去掉 `--dry-run` 后成功返回 `recovered`，保存不可覆盖的 `lateNativePromptAcceptanceRecoveryReceipt`，将当前状态推进为 `closeout_prompt_submitted`。重复调用重新核验当前活动分支，返回 `already_recovered`，不重复写凭据。普通 confirmed/completed 记录没有补证凭据时明确不适用此入口，原正常路径继续保持。

`unknown` 与 `blocked` 均以 12 退出，并返回 `reasonCode` 和原因。缺控制面、缺精确正文、格式不完整或分页不可确认时保持 unknown；显式停止、身份/绑定变化、非指定暂停原因或原生消息已不在活动分支时阻断。此补证入口不改幂等键或重投；受控续验由系统另行持久登记且至多一次。

服务端核验原 run 完成与 handoff、原失败 ledger、精确正文哈希及 token/run/handoff 行、原生 session/message/turn、发生在原投递之后的事件时间，并通过本代宿主的完整分页核对消息仍在活动分支。观测前后重验身份，使用跨进程单飞锁，写锁内复查记录和停止标记。原始转录快照保存字节数与摘要，后续可追加，但不能改写补证时已读前缀。

## 阶段结果与历史

正确绑定的 `paused` 记录可继续通过原 `report-rvf-automatic-closeout-execution-result` 报告 `blocked` 或 `failed`，无需投递成功证明；会话/工作区、run/handoff 仍需核对。此动作不解除暂停。完全相同的报告不增加历史，不同实际结果追加到 `executionResultReportHistory`，已有 completed 结果不可覆盖。

完成报告须已确认投递、由服务端重新验证有效补证，或通过上文规范产物的独立结果验收。land 继续核对真实 commit、当前 run 的 evidence 及摘要、工作区/common-dir 绑定和 HEAD 祖先；base 同步继续核对 land 已完成、本地 base ref 和祖先关系。仅两阶段都真实完成才写整体 `completed`。

## 自动控制验证和交接证据

`session-manager-task-chat-input-delivery.test.ts` 以同一正文重放正常及时观察、三个压缩后正文时间、同一接受时间但观察调度延后、启动等待等安排；证明观察跨过确认截止后会先产生终态，后来接受不会改写回执。测试固定的是受控输入和调度，不是用样本秒数假定生产配置预算。

收尾 service 回归覆盖补证、只读 dry-run、停止/身份切换、分页缺失、活动分支回退、跨 service 单飞、服务重建、阶段历史和 completed 证据门禁；38fd3 正向对照保持正常确认和完成记录不被补证逻辑重排。CLI 集成经过真实 HTTP/tRPC 与 Unix WebSocket，在隔离 HOME 中验证 exit 12、随后补证及服务重建，无真实消费任务或付费模型参与。

本轮实际直接分析的成功样本为 38fd3。9c9c1、df81c、30555 仅作为协调报告背景，本卡没有独立重跑它们，也不把引用等同于已完成回归。

持久交接目录：`~/.cline/kanban/cross-task-handoff-artifacts/task-7e075-rvf-late-native-closeout-acceptance-recovery/`。其中 `analyze-native-closeout-compaction-preconditions.py` 可重建四样本 ancestry 用量观察，`native-compaction-preconditions-observation.json` 保存来源边界与摘要；最终交接附实际检查、提交及逐样本命令。消费者正式恢复由 646eb 协调，本任务不修改它们的账本，不替它们 commit/base-sync，不部署。

## 历史 Land 与本地 base 整合状态的自动对账

恢复器在原生接受补证、会话恢复及续验投递前，先观察规范 Land 工件，再核验已验收 Land 提交是否位于绑定的本地 base ref 的祖先链。核验复用 run/handoff、候选摘要、真实 worktree 与 Git common-dir 身份；固定观察到的 base OID，在短写锁内重新检查后经原结果漏斗追加登记。

完整 run/handoff 绑定已持久化时，`restoring_pre_review_conversation` 与 `restored_pre_review_conversation` 也执行同一只读对账。coordinator 在刚绑定完成凭据后、恢复会话前和投递前复用当前记录操作锁观察；两阶段已独立证明完成就直接追加收口，不再恢复或投递。原生动作前重新探测证据指纹，以发现冷却期间迟到的完成事实；相同指纹仍遵守原有退避与全面核验次数。即使 Land 复用开审前同一 HEAD、工作区从未变化，也不依赖候选漂移暂停兜底。恢复阶段的普通客户端报告仍不得跳阶段；提前登记只接受服务端独立证明，不能借用原生接受记录授予执行资格。结果未知时继续原有已授权恢复流程。

`baseBranchSyncExecutionResult.verificationBasis=verified_base_integration_state` 表示本次独立观察到的等价完成状态。`baseIntegrationObservation` 保存来源 `observed_local_base_ancestry`、workspace/task/token/run/handoff、common-dir、本地 ref、Land/base OID、候选及 scope 摘要和观察时间；`executionEvidenceSha256` 是不含观察时间的证据对象摘要。它不证明某次历史 handback 的执行者、时间或执行过程。原 failed/blocked 报告、投递账本和 pauseReason 保留；已接受完成结果不会被迟到失败覆盖，同一 ref 的 `main` / `refs/heads/main` 报告重放等价。

base 观察预算保存在 `independentBaseIntegrationObservationBudget`：同一证据指纹最多三次全面核验，间隔十五秒；耗尽后每六十秒只探测相关 ref、文件身份及凭据是否改变。变化后重开该指纹的预算，重启不清空计数。失败原因与机器恢复条件保存在同一预算中。规范 Land 的既有预算也增加六十秒能力探测间隔。

待核验阶段与可执行阶段分开。缺少 `blockedReasonKind` 的历史 blocked 进入只读续验；它仍阻止阶段认领，不能自动解释成机器故障或用户禁止。续验必须读取原报告、原生记录和当前用户限制，明确分类的报告追加 `blockedReasonClassificationSource=bound_agent_report` 及历史；未知则继续待验。报告入口补证不会在校验该报告前改换 active delivery。真实写入继续走原生接受、身份及阶段认领门禁。

显式 Stop 不被观察器解除，也不恢复会话、投递消息或认领执行。备用路线的 active/consumed 互斥继续有效；普通结果登记使用同一 normal mutation reservation，不把备用结果冒充普通回执。

跨仓 `review-validate-fix/abc87` 已发布 version 1 历史补充完成证明。缺少规范 Land 回执时，恢复器只读查找原 run 的 `artifacts/supplemental-land-completion-evidence/<sha256>.json`，按精确 task/token/run/handoff/完整提交、实际 Git common-dir、HEAD 祖先和证明及 sidecar 摘要调用 `rvf land supplemental-completion verify`。同 run 出现多个不同目标时保持未知，等待带具体证明引用的执行报告，不选择 latest。消费者不调用 `record`、补审、提交、seal 或 base 整合，也不另建评审资格引擎。

成功追加 `landExecutionResult.verificationBasis=verified_supplemental_land_completion`，`supplementalLandCompletionEvidence` 保存具体 `evidencePath/evidenceSha256`，`supplementalLandCompletionVerification` 保存核验绑定、目标 tree、当前执行资格与观察时间。`doesNotAttestPrecommitReview=true`、`doesNotAuthorizeFollowupExecution=true` 明确这是后来补充的历史验收，不能冒充提交前评审或普通 candidate evidence。完成报告也可在原 `report-rvf-automatic-closeout-execution-result` 接口提供该引用；仅允许 Land/completed，服务端独立重放核验。

已验收的补充 Land 可以供只读 base 祖先观察复用，base 结果保存 `supplementalLandCompletionEvidenceSha256`，不伪造 `candidateEvidenceSha256` 或打开 base-branch-sync 快路径。核验记录另存证明中冻结 scope 原件的 `scopeContractSha256`；当前 run 的 scope 必须与该原件同摘要，不能改指另一条已含 Land 的 ref 后补登成功。`rvf-history` 单列来源 `kanban_server_verified_supplemental_land_completion`，即使 base 尚未整合也保留已接受的历史完成；当前候选覆盖仍须重新鉴证。以后工具安装或缓存变化不撤销已接受事实。

`supplementalLandCompletionObservationBudget` 持久保存同指纹三次、十五秒退避及耗尽后六十秒轻量探测，包含失败原因和恢复条件。证明、bundle、sidecar、handoff、目标 HEAD 或核验程序变化后自动重验；`awaiting_machine_evidence`、`invalid_evidence`、`execution_prohibited`、无效响应或未安装能力均不能登记成功。写入仍沿用记录操作锁、normal mutation reservation 和结果漏斗，落盘前复查证明、绑定、Stop 与备用 active/consumed 状态。Stop 样本不触发核验或唤醒。

只读程序沿用 `rvf-history` 的 `KANBAN_RVF_INSPECTION_EXECUTABLE_PATH`；未设置时使用用户 home 的 `.rvf/bin/rvf`，`RVF_HOME` 仅作数据根。生产方未部署时可把覆盖项指向正式发布 checkout 的只读 wrapper；消费端不猜测生产方源码路径或安装新插件。

正式生产方导出的合成夹具可通过以下 guarded 链路消费，正例要求历史完成与精确引用匹配，负例覆盖错误 task、摘要与重新签摘要后仍遗漏的同路径差异。夹具不用于真实任务记账，真实 `8bd3c` 的 Stop 保留。

```sh
KANBAN_RVF_BOUNDARY_CONSUMER_REPOSITORY=<正式 RVF checkout> \
KANBAN_RVF_SUPPLEMENTAL_CONSUMER_CONTRACT_FIXTURES_FILE=<正式导出清单绝对路径> \
npm run test:guarded -- --project runtime-integration \
  test/integration/rvf-supplemental-completion-consumer-contract.integration.test.ts
```
