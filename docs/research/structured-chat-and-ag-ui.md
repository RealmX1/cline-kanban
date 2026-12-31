# Kanban 原生结构化会话实施计划

**首批交付是桌面端的 Codex 主会话。** 本机新建 Codex 任务时，环境探测通过便默认选中「对话」，用现有 ChatGPT 登录，在看板内发消息、查看工具执行、回答问题、处理审批、暂停和恢复。整个交互过程无需启动 TUI、挂载 PTY、解析屏幕或模拟按键。三家独立验收，当前范围见下表。

**AG-UI 冻结为技术储备。** 保留[协议资料](https://docs.ag-ui.com/spec/1.0)和[初稿评审记录](#5-独立评审与处置)。移除事件映射、对照实验、依赖、导出器和相关验收，不为将来接入预设接口。出现独立客户端或跨产品互操作需求时再单独评估。Antigravity 仍采用 ACP。

本版依据 `origin/main` 的 `924499ac5` 修订。前一轮调研基线为 `dc92e78e6`，上游样本为 Orca `1af78380` 和 T3 Code `fe80c688`。[首批](#4-实施与验收)第 1–4 项已有实现，第 5 项的安装版真实回合与费用归属尚待验证。

## 当前实施状态与切换规则

下表记录本机桌面主会话的接入进展。下方原始里程碑保留设计依据，开放范围以本节为准。

| Agent | 新任务 | 已经工作的会话 |
| --- | --- | --- |
| Codex | 本机探测通过，默认 App Server 对话 | 本机受管原始主会话可按同一线程在对话与终端间切换 |
| Antigravity | 本机探测通过，默认 `agy acp` 对话 | 可按会话 ID 重启 GUI。终端与 ACP 交叉读取历史已实测，正式切换仍待验证原生排他、权限和费用控制 |
| Claude Code | 通过登录与配置检查后可选 Agent SDK 对话 | 使用确切 UUID 续接。当前验证环境未登录，保留终端默认，尚未开放跨通道续接 |
| OMP | 沿用现有 ACP 默认和手选终端 | 保留原切换流程 |

在任务详情选择对话或终端。工作中可预约，原回合保留输入与审批归属。终端切对话可先看只读文档，反向切换时继续看原 GUI。预约可撤销，主动 Stop 取消预约。请先处理终端输入框中的草稿、未送达消息和待答。停止后点「切换并恢复」会续接同一原生线程。原始建卡快照不变，新的恢复通道只在核验目标执行者、线程、账号、历史文件和末轮后保存。队列暂停认领，既有草稿不自动发送。接管失败或运行时意外退出后需在原卡核对处理，不自动新建、重投原题或启动第二个执行者。

### 按 Agent 回退

在运行时环境变量 `KANBAN_DISABLED_NATIVE_CHAT_AGENTS` 中用逗号分隔要停用的 Agent ID，例如 `codex,antigravity`，重启运行时后生效。只关闭对应 Agent 的新建对话和通道接管。已启动的会话仍能沿原通道核对和恢复。移除相应 ID 后重启即可重新开放。

### 本地验证范围

- Codex CLI 0.180.0 通过真实 ChatGPT 登录在隔离目录读取文件、审批允许和拒绝、中断、原 ID 恢复。经原生终端追加一轮，再由 App Server 读取同一历史并继续回答。未测试同一回合两个界面同时写入，生产路径不允许这样做。
- Antigravity 1.6.7 使用签名 CLI 和本人 Google OAuth，独立配置目录显式关闭 [AI 额外用量](https://antigravity.google/docs/plans/)。Gemini 4 Neon 真实执行 Plan、审批、取消、串行投递和跨进程恢复。运行时以登录及订阅档位为证据，仍需在安装版人工核对实际计费。
- Claude Code 2.1.331 与 SDK 0.2.132 已完成无输入握手及隔离模拟交互。未登录时不自动登录，不替换为 API Key。登录后的真实交互、订阅计费与切换独立验收。

## 1. 主线变化与复用边界

运行时管理执行归属、投递、权限和恢复。各后端把原生回调投影到现有消息契约，经 tRPC 快照和运行时推流交给[统一时间线](../../web-ui/src/components/detail-panels/agent-conversation-timeline.tsx)。浏览器复用输入栏、草稿和 Queue，不增加第二套消息库、事件总线或模型代理。

| 新基线已有能力 | 对实现的影响 |
| --- | --- |
| [独立委派与跨设备 Claude](../external-agent-delegation.md) | 本机四宿主按次执行，Codex 用 `exec --json`。远端 Claude 每次提交单条输入，校验会话后取最终结果。复用可执行文件发现、模型列表解析和原生身份核验经验。持续聊天单独管理实时回调、待答与 Queue，不接管委派记录 |
| [并行建卡和恢复](../task-editor-creation-submission-recovery.md) | 通道随各窗口的草稿、冻结请求、启动快照和跨机指纹保存。重试沿用原 ID 和通道，改通道视为新请求。能力探测沿用[模型探测的独立请求](../../web-ui/src/runtime/runtime-config-query.ts)，切换设备、项目或 Agent 时丢弃迟到结果，不能阻塞分支加载或终端建卡 |
| [驾驶舱原会话](../../web-ui/src/components/cockpit/transcript.tsx)与[撤题](../../src/cockpit/questions.ts) | 沿用 DSCC 只读定位和题目修订隔离。本人聊天原话可按既有规则用于撤题，撤题不会授权或答复原生工具。保护已输入的答案，禁止从同文消息、历史或撤题结果推断批准 |
| [冷启动身份校验](../../src/trpc/runtime-api.ts) | 唤醒前依次核对目标会话当前身份、持久身份、最近启动 Agent 和卡片选择。保留退役 Agent 拦截。卡片改选 Codex 不能让旧 Cline 历史重新获得执行权 |
| [网络消耗统计](../network-usage.md) | 复用已有统计区分首帧、增量和重连。当前 [WS 分类](../../src/diagnostics/network-usage.ts)将聊天帧计入 `state.other`，测量聊天专属流量时在隔离浏览器按帧类型计字节，不把整项归给聊天，也不叠加不同层的流量 |

### 设计依据

- Orca 的[结构化聊天与终端聊天](https://github.com/stablyai/orca/blob/1af78380db6fa61c3e45e8c3de13da0b2bdfa5a2/docs/site/content/docs/agents/native-chat.mdx)分开处理，旧终端上的聊天视图仍依赖原终端。其[会话 RPC](https://github.com/stablyai/orca/blob/1af78380db6fa61c3e45e8c3de13da0b2bdfa5a2/src/shared/rpc-contract/rpc-params-catalog.generated.ts)区分发送、订阅、答复审批和问题。T3 Code 通过[执行服务](https://github.com/pingdotgg/t3code/blob/fe80c68899c090cc2f7efc188eb41a0efdd3d480/apps/server/src/orchestration-v2/RunExecutionService.ts)消费各后端的事件。两者都由应用承担会话管理。
- 本仓[双协议原型](../../.plan/docs/ACP/codex-app-server-and-acp-comparative-prototypes-report.md)已跑通过真实 Codex 和共享面板，样本有限。原型复用了 ACP 内容类型，忙时仅支持打断再发，未覆盖生产 Queue 和自由文本提问。现有 [Antigravity 实验](../terminal-io.md)仅验证独立 ACP 的部分本地行为，未证明能接管活跃 TUI。请求 ID 不能保证幂等，取消后仍可能入史，重启可能丢 Plan 模式。

## 2. 接入与订阅

| Agent | 两家上游实现 | 看板采用的执行路径 | 进入试点前的阻断项 |
| --- | --- | --- | --- |
| Codex | [Orca](https://github.com/stablyai/orca/blob/1af78380db6fa61c3e45e8c3de13da0b2bdfa5a2/src/main/codex/app-server/codex-app-server-connection.ts) · [T3](https://github.com/pingdotgg/t3code/blob/fe80c68899c090cc2f7efc188eb41a0efdd3d480/apps/server/src/orchestration-v2/Adapters/CodexAdapter.ts) | 原生 App Server，ChatGPT 登录。复用原生线程引导和配置核验，独立管理 App Server 生命周期 | 确认唯一写入者、原生接受证据和重启恢复。Steer 与分支操作单独验证后开放 |
| Claude Code | [Orca](https://github.com/stablyai/orca/blob/1af78380db6fa61c3e45e8c3de13da0b2bdfa5a2/src/main/claude/claude-stream-json-connection.ts) · [T3](https://github.com/pingdotgg/t3code/blob/fe80c68899c090cc2f7efc188eb41a0efdd3d480/apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts) | 官方 Agent SDK 驱动本人登录的原版 CLI。验证 query 消息流、canUseTool、提问和恢复 | 本仓锁定 SDK 0.2.132，已用于 fork 和[远程受限执行](../../src/external-delegation/remote-claude.ts)。核对流式输入、Hooks、提问、权限及版本兼容性。升级须回归 fork、交接和远程协作 |
| Antigravity | [Orca](https://github.com/stablyai/orca/blob/1af78380db6fa61c3e45e8c3de13da0b2bdfa5a2/src/main/antigravity/acp/antigravity-acp-launch-spec.ts) · [T3](https://github.com/pingdotgg/t3code/blob/fe80c68899c090cc2f7efc188eb41a0efdd3d480/apps/server/src/orchestration-v2/Adapters/AntigravityAdapter.ts) | 官方 agy acp，个人 Google 登录。映射 session/prompt、session/update、session/request_permission | 验证真实回复、忙时追加与取消、载入历史、重启权限和同一会话的排他性，不能从已支持复刻推断可长期交互 |

**计费归属是准入条件。** 首批仅允许本人在本地桌面主会话使用新增通道。后续单独验证同一人的多设备使用。跨实例操作权限本身不能证明订阅者身份。无法独立确认本人时，拒绝远端启动、输入、审批、切换和自动唤醒，只在授权范围内提供只读历史。

[委派宿主](../../src/external-delegation/hosts.ts)允许传递各家 API Key 和部分路由设置。订阅通道只复用二进制查找、版本和模型探测逻辑，独立核实最终凭据来源。探测成功只能说明程序可用，不能证明请求计入订阅。

- 使用官方登录流程。看板不代收、提取、中转或保存订阅令牌，不提供自建 Claude 账号登录。核对 [OpenAI 登录](https://learn.chatgpt.com/docs/app-server)与[套餐](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)、[Claude 套餐](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)与[凭据边界](https://code.claude.com/docs/en/legal-and-compliance)、[Google ACP 登录](https://antigravity.google/docs/ide/extensions/acp/)与[用量](https://antigravity.google/docs/cli/commands/usage/)。个人本机使用的结论不外推到代用户调用、共享账号或托管服务。
- 订阅模式在启动、恢复、重新登录、每次可能触发模型调用的投递或答复前复核官方程序、认证方式与目标身份，隔离会改变路由的 API Key、云端配置与代理覆盖，不改用户全局设置。无法确认、登录失效、额度耗尽或需额外付费时停止新投递并保留草稿，提示本人处理。禁止自动购买、重置额度、切账号或改走付费 API。认证有检查与使用之间的时间差，已发出的请求或在途回合仍可能计费，不承诺零费用。测试启动后切换账号、项目注入密钥和自动唤醒，不得沿用过期结论。
- 获准实测时在隔离的测试项目内，每家用同一账号先确认套餐和超额付费设置，串行运行最小已知请求，通过厂商账单或用量界面核对归属。区分登录成功与账单证据，若后台延迟或无法核实则标未知。新任务预选对话不证明计费归属，运行时仍须核验官方路由与登录，失败时不自动转用其他凭据。只留脱敏结论、版本和时间。[配额控制面](../subscription-quota-observability-and-quota-blind-isolation.md)继续独立，禁止把余额、令牌或账户明细送进工作 Agent、通用 WS 和日志。

每家接入前分别确认政策适用范围和可取得的证据。Claude 必须明确指定官方原版可执行路径，记录生效 CLI 与 SDK 版本、配置来源，区分 SDK 自带程序和本机程序。验证允许规则、拒绝规则、Hooks 与 SDK 回调的实际优先级，不能只靠 `canUseTool` 做门禁。若政策、个人登录或费用归属不成立，暂停该 Agent 试点并保留原路径，不把其余 Agent 一并阻断。

## 3. 数据流与接口变化

### 启动和执行

1. **新建与切换分开。** 扩充[通道选择](../../src/core/agent-session-transport-selection.ts)和[创建快照](../../src/core/creation-startup-settings.ts)。首次启动使用卡片保存的选择，侧会话单独保存。既有 Codex 终端卡不迁移。旧 OMP 已启动会话按自身通道续跑，无固化值且从未启动的卡沿用全局默认，保留 TUI ⇄ ACP 切换。本机新建 Codex 主会话且没有历史来源时，探测通过默认选「对话」。探测中允许直接选终端，探测失败时预选终端。手选、已冻结的请求和续跑优先，远端和既有终端不自动迁移。原生 Codex 主会话在支持交接与复刻前明确关闭这两项入口，保留全新上下文协作。首次启动结果不明时仅在用户预览原题并确认后允许重发。OMP 新任务默认 ACP，保留全局终端偏好。
2. **按实际执行者分流。** [运行时入口](../../src/trpc/runtime-api.ts)按所属实例、项目、卡片代次、目标会话、原生绑定和进程代次校验，活会话以 `sessionTransport` 为准。启动、输入、审批、回合中断、Stop、回收、后台唤醒和诊断均指向同一执行者。通道不可用时说明原因，发送前允许用户改选终端。发送结果不明时禁止自动切换。
3. **Codex 无终端启动。** 沿用 `codex_app_server_subprocess`，复用[连接原型](../../src/agent-conversation/codex-native-conversation-connection-runtime.ts)的 Unix socket、线程 ID 和事件投影。[原控制宿主](../../src/codex-native-session-control-host/codex-native-session-control-host-process-entry.ts)依赖 TUI 退出，新增通道应独立持有 App Server、处理启动失败与退出，并复用原生配置回读。核验模型、权限、沙箱、审批接收方和 Plan 模式。恢复只能续接明确的线程 ID。
4. **按后端注入连接。** 通过[既有连接接口](../../src/agent-conversation/structured-agent-conversation-connection-runtime.ts)为每个后端注入独立连接，复用[会话服务](../../src/acp-client-session/acp-task-session-service.ts)中的状态、投递、待答及推流。恢复和异常诊断按实际通道处理。[生产回收器](../../src/server/transport-aware-agent-session-reclamation.ts)目前拒绝接管比较原型。仅对确认拥有执行权的正式会话开放回收，保留对实验宿主的保护。只对真正的 ACP 连接执行协议握手，保留原有 OMP 行为。
5. **能力按安装版本声明。** Codex、Claude SDK 和 Antigravity ACP 各自报告附件、审批、问题表单、计划、模型、推理强度、追加指令、分支与恢复能力。本机 Claude 增加 SDK 通道，Antigravity 复用 ACP 通道。旧端未知能力默认关闭。同步更新 API schema、tRPC、推流和 Web 类型，前端按能力展示操作与不可用原因。跨设备沿用入口白名单和执行围栏，发送新字段前核验对端支持。

### 显示、输入与控制

- **时间线**沿用 `RuntimeTaskChatMessage`，以稳定消息 ID更新回答、公开的推理摘要、计划和工具结果。命令开始、参数到齐、执行完成与失败分别显示。长输出按需展开，用户回看上文时不强制滚到底部。附件、行内 Diff、分组和子 Agent 视图随后扩展，父子关系只用可信原生身份。
- **输入**复用长消息输入栏和[投递协调器](../queued-task-prompt-delivery-semantics.md)。空闲直接发送，忙中普通消息排到回合结束。显式 Steer 只在后端确认支持时启用，不能模拟为打断重发。Interrupt 取消当前回合，Stop 暂停后续执行，Restart 核验归属后恢复原会话。程序消息、人工消息和启动指导保留来源。
- **交互**直接回复原生请求。原型尚会跳过无选项问题，首批须覆盖命令、文件、权限、计划、单选、多选、自由文本及多问题答复。把问题 ID 和经校验的答案加入现有决策接口，保留旧选项格式。未知或敏感请求不自动批准。Plan 与权限档独立，重启后权限不明时不执行。
- **阅读**沿用 [DSCC 稳定快照、分页、搜索和延迟正文](../task-conversation-transcript-document-reader.md)。查看历史不改变执行通道。保留[完整页绕过骨架缓存](../../web-ui/src/hooks/use-task-conversation-history.ts)的行为。Done、已过期请求和历史记录不显示可执行的审批按钮。只向浏览器投影获准字段，禁止原样转发宿主日志或凭据。

### 生产接口复用与失败恢复

| 现有入口 | 最小增量与验证 |
| --- | --- |
| 会话宿主、[跨实例认领](../peer-kanban-instance-task-claim.md) | 复用卡片的迁出与接收围栏、会话启动互斥和宿主写入权。增加原生绑定与执行代次核验，覆盖程序投递、审批、恢复和自动唤醒 |
| Queue、原生接受证据 | 保存逻辑输入与原生请求、回合的关联。沿用待核实与迟到确认记录，不新增第二个投递账本 |
| 实时决策答复 | 扩展待答记录，关联会话代次、请求身份、原生有效期、答复意图和结果。只从当前运行时取可操作项 |
| getTaskChatMessages、task_chat_message、task_chat_cleared | 当前[快照与事件](../../src/core/api-contract.ts)按任务寻址，[浏览器缓存](../../web-ui/src/runtime/use-runtime-state-stream.ts)按任务更新。新通道增加会话、投影代次与共享序号。清空事件同样隔离，主侧会话不可互相覆盖 |
| getTaskConversationHistoryPage | 维持快照修订及原生分支校验。只在原生身份和落盘边界相符时合并已确认前缀，保留现有分页和正文加载方式 |

**写入归属**。所属实例已提交的卡片迁移状态决定哪一方有资格执行，宿主在每次写入的临界区内再校验本代所有权。交接时先冻结来源，排空或标记在途操作，确认旧执行者不能继续写入并持久化释放，接收方核验来源确认后才激活。没有跨机原子事务假设。来源失联、进程暂停、旧宿主无法隔离时，禁止凭心跳超时接管。测试 A 断网、B 申请、A 恢复后迟到写入。外部 CLI 不受看板锁约束，优先使用原生排他或隔离存储，检测到他处续接或不可解释的历史推进即转只读。无法可靠隔离的后端不开放共享历史接管。

**回执未明**。发送前先持久化意图和目标代次，进入可能写入阶段前先落状态，写出后记录可取得的原生身份和接受回执。崩溃后只凭可唯一关联的原生证据补确认。同文重复、历史未刷盘、取消后迟到入史都不能按文本判定。显示「未确认送达」，提供重新查证、放弃等待和明确提示重复风险后的手动重发。放弃只结束本地等待，保留原记录接收迟到证据。手动重发使用新输入身份并关联旧记录，仍须拥有执行权。Stop 暂停队列且保留草稿，重启后由用户确认再释放积压输入。

**审批中断**。先在运行时持久化独占认领与答复意图，再写原生请求并保存结果。认领超时或宿主重启后重新查询原生待答。能证明未写出且原请求仍有效时重新开放，已处理则关闭，不能证明时只许查证、放弃或停止旧会话，禁止按超时自动批准或重复提交。断网时禁用并提示「连接恢复后重新核验」，过期显示「请求已失效」。登录失效显示「请在运行设备重新登录」，恢复后不得自动发送草稿。

**历史与实时的接缝**。先订阅并缓存同会话事件，再取带同代序号的快照，应用快照之后连续的增量。代次变化、序号断档或缓存溢出时重新取快照。用原生消息或工具身份对齐持久历史和实时尾部，持久快照的修订号与实时序号不能直接比较。缺失稳定对应时分开显示并标记未核实，不拼接错误分支。试验在读快照时插入更新、延迟刷盘、同文两次输入和旧代清空事件。

### 三类入口的隔离

- **本地长驻会话**从所选会话读取当前待答。浏览器发送时分开传宿主卡和目标会话，切换主侧会话时隔离草稿、清屏消息和过期回执。
- **按次委派和远程 Claude**继续由 Sessions 入口通过 `externalDelegation` 和 `updateExternalDelegation` 操作。本机委派沿用独立候选。跨机执行仅限 Claude，要求 v1 握手、接收开关及至少 operate 的授权。By the way、Plan 和逐工具询问档保持只读，Peer 写入另验信任，命令在原机逐条核准。远程 Claude 仅使用 owner MCP，禁用普通工具和 Hooks。不能将这些限制直接套到本机交互会话。断线按原执行 ID 查报告，未知不自动重放，也不转到本地执行。
- **驾驶舱和历史阅读**只从对应设备、工作区、卡片代次、会话与题目修订读取快照。撤下许可题仍须核验同一会话中提问后的本人原话。切题、离线、失权时丢弃过期响应，已有填写内容不得被异步结果覆盖。

## 4. 实施与验收

### M1 · 首批五项，交付桌面 Codex 主会话

| 编号 | 依赖 | 交付 | 验收重点 |
| --- | --- | --- | --- |
| 1 | 无 | 通用启动选择、执行路由与能力声明 | 同文双窗分别创建对话与终端任务。刷新、重试和慢探测不串窗。旧卡、OMP 设置及退役身份拦截不变 |
| 2 | 1 | Codex 原生宿主和本人订阅认证 | 无 TUI 和 PTY 即可完成启动、续接和关闭。启动后改账号或注入 Key 时阻断新投递，旧宿主未确认退出时不能另启 |
| 3 | 1、2 | Queue、原生待答和恢复 | 验证写前失败、写后丢回执、抢答、认领后崩溃、Stop 后迟到结果、空闲回收与后台唤醒。消息和审批均可查证，不自动重投 |
| 4 | 1 | 桌面时间线、输入栏与控制 | 可用模拟后端与 2、3 并行。能看到流式正文和工具结果、回答问题、处理审批、保存草稿、中断与停止，刷新不重复显示 |
| 5 | 2、3、4 | 在隔离项目里完成真实 Codex 任务 | 下述用户流程全程可操作，核对真实身份与计费证据，保留 Terminal 兼容路径 |

**首批验收流程**

在有测试授权的本机上用已有订阅登录，确认新建 Codex 任务预选「对话」，另建手选终端的对照卡。在对话的 Plan 模式下让 Codex 检查测试文件并提出澄清问题。用户答复、确认计划，在需审批的权限档下允许一次编辑并拒绝另一项操作。核对文件变化和工具结果。执行时追加一条普通消息，刷新后检查 Queue、草稿及已确认的答案，再分别验证 Interrupt 和 Stop。重启运行时，核对原线程、权限、回合边界与未发送内容。登录需要在宿主机完成时明确提示，不在手机或其他设备代收凭据。

### 后续批次

| 编号 | 依赖 | 交付与专属验证 |
| --- | --- | --- |
| 6 · M2 | 5 | 长历史与实时尾部、文件和 Diff、附件、子 Agent、手机 Focus View、Peer 和 By the way。验证同文不同题、先骨架后全文、切卡及多端答复。补 Codex Steer 和原生分支控制 |
| 7 · M3 | 5 | 本机 Claude Agent SDK 持续会话。固定官方程序路径，验证 Hooks 与回调去重、权限规则、原生续接。测试同卡本地会话和远程委派并存，消息、审批、停止和恢复互不影响 |
| 8 · M4 | 5 | Antigravity 经官方 `agy acp` 接入。验证登录、工具审批、忙时串行输入、取消迟到、load 与 resume 差异、重启 Plan 和权限。无可靠 Steer 或撤销能力时关闭对应操作 |
| 9 · M5 | 6 及对应后端验收 | 按 Agent 分别验证跨机本人访问、认领、Fork、精确 Rewind 和 Handover。旧端不支持或身份不明时只读。为其余完成适配的 Agent 开放新任务默认对话和单任务覆盖。存量不自动迁移 |

6、7、8 可并行，后两家各自复跑首批交互与恢复场景。跨设备新建需让通道进入请求指纹，并验证旧端握手、撤销信任和重试幂等。分支操作须确认原生身份、回合边界及原执行者退出，失败保留原分支。会话回退不承诺恢复工作树文件。

### 验证与回退

- 从协议样本和模拟进程入手，逐个写入窗口注入崩溃、丢回执和并发请求。再用隔离 CLI 和浏览器完成端到端测试。合成事件不能代替真实订阅与后端行为验证。每家以自己的真实验收结果决定是否开放。
- 覆盖现有 TUI、OMP、Done 阅读、后台唤醒、跨项目卡片和快捷键。记录首字延迟、长历史首屏、流式绘制延迟、峰值内存和传输字节数，区分模型网络耗时与 GUI 开销。仅记录脱敏汇总。
- 实施时运行仓库受影响测试及类型检查，涉及前端或共享契约另跑 Web 类型检查和浏览器用例。真实部署后核对只有打包环境才能证明的安装发现、跨实例恢复和 UI 行为。
- 遇到身份不符、重复执行、权限放宽或计费归属不明时，停止受影响通道的新启动和投递，保留原生历史和未发送草稿，恢复新任务原默认值。活会话先核验所有者与在途请求，再由用户选择恢复或经已验证的交接路径打开终端。单项能力不支持时仅关闭该操作。

## 5. 独立评审与处置

ws-a 协调卡 a0482 对同一份 13,710 字节的初稿发起三席独立文字评审。初稿 SHA-256 为 `7b9d2ea8309b0e96ff367e1039ab24fda7360014c50eb6643798581e5cefaff5`。型号依据该卡返回的核验说明。三席评审针对初稿，后续冻结决定和基线修订未再送审。下表按当前实施批次标记跟进项。原始会话和包含身份信息的证据留在所属设备。

| 席位 | 协调卡核验依据 | 处置定位 |
| --- | --- | --- |
| C · Claude Code 2.1.358 | modelUsage 中唯一的 canonicalModel 为 claude-opus-5-6 | 原意见 1–8 |
| X · Codex CLI 0.174.0 | 首次临时会话缺型号记录，复核时线程与原生记录匹配，turn_context.model 为 gpt-6.3-astra | 原意见 1–5 |
| N · Antigravity CLI 1.6.5 | 修正 Plan 参数冲突后重跑，主回复 PLANNER_RESPONSE 为 gemini-4-neon-xhigh，正文与结果匹配 | 按原文 P0、P1、P2 分组 |

| 意见 | 取舍与依据 | 后续验证责任 |
| --- | --- | --- |
| C1、X2、N P0.2–3 | 采纳丢回执与审批崩溃反例。现有 Queue 已保留未确认和迟到补证，扩展人工出口。仅凭超时释放审批可能重复执行，故不采纳自动回收再投 | 2、3、5 |
| C2、X1 | 采纳外部续接和网络分区风险。已有迁移围栏负责资格，不能证明外部进程停止。补写入时核验和不能隔离时拒绝接管 | 2、3、9 |
| C3–4、C6、N P0.3、P1.2 | 采纳身份漂移、个人使用限制、版本锁定与配置来源检查。条件不满足时仅暂停对应通道，保留重新验证机会 | 2、5、7、8 |
| X3、N P1.1 | 采纳快照与订阅间隙。当前接口没有共享游标，补同代重取，划清实时和落盘边界 | 3、4、6 |
| C5、X4、N P0.1、P2 | 三席均对单后端对照能否证明跨端收益提出质疑。初稿修订时曾保留隔离实验，后续决定冻结 AG-UI。跨后端差异继续通过原生接口验收 | 5、7、8 |
| C7–8、X5 | 采纳试点拆分和离线、登录、队列提示。执行安全故障阻断通道，单项交互不支持时只关闭该能力 | 4、5、6 |
