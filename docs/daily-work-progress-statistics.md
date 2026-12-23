# 今日进展与里程碑庆祝

顶栏的今日进展显示本工作日进入 Validation、进入 Done 的不同任务数，任务内的人工 prompt 数，以及看板任务会话的 token 用量与等效 API 价格。默认汇总全部已登记项目，展开后可切换单项目；该选择独立于看板的项目范围。

## 交互

- 点击顶栏摘要，在导航下方以 overlay 覆盖工作区；手动打开后保持展开。
- 达成里程碑时向下展开 8 秒，可提前收起。60 秒内的多个成就合并为一轮反馈。
- 展开区不参与工作区布局，不挤压或移动原有面板；高度受可用工作区限制，内容过高时内部滚动，不使用模态遮罩或焦点转移。手机 Focus View 中的导航、任务详情和按键栏不受其展开状态控制。
- 最近 3 项成果可以直接打开所属项目的任务。动效遵循系统减少动态效果设置。
- 首次加载、项目范围切换、历史回填和重连只对齐统计，不回放庆祝。跨页面的领取由服务端原子去重，并持久化。

## 工作日与日界线

「今日」是**工作日**：在浏览器 IANA 时区的本地墙钟时间达到日界线时切日，日界线之前的活动归前一工作日。日界线默认 04:00，可在展开区设为 00:00–08:00（步长 30 分钟）；设为 00:00 即本地自然日。

- 设置保存在运行时 HOME 的 `daily-work-progress-statistics/work-day-settings.json`，跨设备共享；浏览器 localStorage 只存首屏副本。不放进已确认统计 JSON：那份文件的锁覆盖整轮采集，旧运行时重写时也会丢掉不认识的键。
- 进展三项的分桶、阶段去重、历史起点、7 日均、纪录、里程碑与 achievementId，以及 token 统计，全部按同一日界线切日。切日用 `src/core/daily-work-progress-work-day.ts` 按本地墙钟判断，不用 epoch 减日界线，夏令时当天的工作日为 23 或 25 小时。
- 浏览器在下一次日界线到达时重算 dateKey；summary 回显运行时的设置，与本地副本不一致时重算后重读。
- 改日界线会换掉当天全部 achievementId，运行时先把观察中的视图静默重建基线，已达成的里程碑不会重新庆祝。其他运行时经设置文件的 mtime 感知变化。
- 秋令时回拨期间，若日界线落在重复的那一小时内，第二遍经过的时段按本地墙钟仍归前一工作日。默认 04:00 不受影响。

## 计数

| 指标 | 来源与规则 |
| --- | --- |
| 进入 Validation | 已提交的向前移列事件；同一项目、任务世代、日期内去重 |
| 进入 Done | 已提交的完成移列事件，包含直接收尾；同一任务世代当天只计一次 |
| 人工 prompt | 已确认任务身份关联的原生用户提交；首次需求、后续指令及任务内独立会话 |

Done 的 canonical 列 id 沿用 trash，对应 task_card_moved_to_trash_column。统计读取这一真实事件；恢复、初始化基线和永久删除不会被当成新的完成。进入 Done 不等于部署后验证通过。

人工 prompt 复用 `submitted-user-prompt-transcript-record-parser.ts`（涵盖 Claude、Codex、Antigravity、Kimi wire 1.5 主会话与 OMP）。Kimi 只认 `context.append_message` + `agentId === "main"` + `message.origin.kind === "user"`，排除 `injection`、`skill_activation`、`task` 及 `user prompt submit hook` 附带块；程序化投递回执的 ±5 秒窗口同时识别 `timestamp`、`createdAt`、`created_at`（Antigravity）与 `time`（Kimi）。来源发现时若 Antigravity、Kimi 或 Claude 会话摘要尚未落盘 `transcriptPath` 但具备 `nativeSessionId`，分别兜底核验规范路径（Claude 经 `resolveClaudeTranscriptFileForAgentNativeConversationSession` 按工作目录精确核验 UUID 转录文件）。统计额外排除已知程序化注入、自动通知、子代理记录、上下文注入，并对 Codex 双表示及 fork 继承记录去重。同一正文在不同时间的真实提交分别计数。无法确认时间、身份、格式或历史覆盖时，显示已确认记录及覆盖提示。

## 历史与里程碑

- 任务指标：1、3、5、10、20、50、100。
- 人工 prompt：10、25、50、100、200。
- 具备前 7 个完整工作日后，开放严格超过历史单日最高值、严格超过前 7 天日均两种历史成就；日均包含零活动日。
- 开始记录当天可能只有部分记录，历史比较从下一完整工作日开始。比较范围随项目选择一致变化。
- 历史纪录和超越日均，每项指标每天各庆祝一次；纪录继续增长时更新数字。

人工 prompt 的历史比较要求来源清单已读取、已纳入来源均读取完整，或有明确的分身排除证据。分身不形成历史缺口；不支持、无法识别、缺少已启动会话转录的来源仍显示部分覆盖。空来源清单不能证明历史完整，即使项目发现成功也保持未知；已确认读取完整且没有输入的转录可以贡献零活动日。

## Token 用量与等效 API 价格

展开区按面板实际可用宽度（`@container`）在宽容器下采用统一两行双栏布局、窄容器或展开宽侧栏时同步退回单列上下：第一大行左侧显示 Token 用量总量、等效 API 价格、三项分解（Input 为未缓存输入加 cache write、Cache read 附缓存命中率、Output 含 reasoning）、今日近 7 个工作日日均与带占比细条的 Provider 拆分，右侧显示本工作日的任务流转（进入 Validation、结案）与人工 prompt 及里程碑进度条；第二大行左侧显示近一年 53 周热力图，右侧显示最近任务成果；底部统一收口价目口径与覆盖说明。Token 区块可在「今日 / 近 24 小时 / 近 6 小时 / 近 1 小时」之间切换，滚动窗口只作用于 Token 区块。顶栏宽屏将今日 Token 总量（超宽屏附等效费用，含未定价时带「起」）前置在任务计数之前，与展开区首行阅读顺序一致。

**范围**：只统计已进入来源清单的看板任务会话，即主会话与侧会话，并纳入 Claude Code、Antigravity 与 Kimi 的子代理转录。Kanban 后台维护作业（如探索作业）不计入。

| agent | 读取 | 去重键 |
| --- | --- | --- |
| Claude Code | assistant 记录的 `message.usage`（含 `cache_creation` 5m/1h 细分、`speed`、`inference_geo`）；主转录与 `<转录去掉 .jsonl>/subagents/` 下递归发现的全部 `agent-*.jsonl`（含嵌套 `workflows/wf_*/agent-*.jsonl`，跳过软链，最大深度 6、上限 512 文件 / 512 目录，按最近修改优先并上报截断/不可读覆盖提示） | `claude:<message.id>`：同一 message 的多个内容块行、subagent 与 fork 复制只计一次 |
| Codex | `event_msg/token_count` 的 `last_token_usage`；模型取同一分段此前最近的 `turn_context` 或 `thread_settings_applied`，套餐取事件的 `rate_limits.plan_type`。`service_tier` 为 fast/priority 按快速档，缺失或 default 为标准档，ultrafast 在已声明型号（`gpt-6.2-sol` / `gpt-6.2-astra`）按当前 3× 促销价估算（2027-03-01 起按官方公告调至 6×，届时需更新），flex 与未支持 ultrafast 的型号原样保留并标为未定价。`model_provider_id` 不是 openai 时单独成组，不套用 OpenAI 价目 | `codex:` 加 `[total_token_usage, last_token_usage]`：重复推送的事件只计一次；`info: null` 跳过 |
| Antigravity | `transcript_full.jsonl` 中 `MODEL/PLANNER_RESPONSE`（`DONE`/`CANCELED`/`ERROR`）与 `SYSTEM/CHECKPOINT`（`DONE`）的 `input_tokens` / `cache_read_tokens` / `output_tokens`；`CHECKPOINT` 缺 `model` 时沿用同文件游标最近模型。仅从 `status === "DONE"` 且正文头部锚定 `Created the following subagent:` 的 `GENERIC` 记录在 `>= notBeforeEpochMs` 后增量发现子代理 `transcript_full.jsonl`（BFS 防环、上限 64 文件）。归入独立 `providerId: "antigravity"`（UI 显示 `Google（Antigravity）`），按模型分别查 Google 或 Anthropic 价目 | `antigravity:` 加 `[type, step_index, occurredAtEpochMs, modelId, input, cacheRead, output]`：fork 副本自然去重，rewind 复用 `step_index` 后的新请求保留 |
| Kimi | wire 1.5 `usage.record`（`usageScope` 为 `turn` 或 `session` 压缩）的 `inputOther` / `inputCacheCreation` / `inputCacheRead` / `output`；主会话与同目录 `agents/<id>/wire.jsonl` 子代理一并采集。官方 `kimi-code/*` 归入 `providerId: "kimi-code"`（UI 显示 `Moonshot（Kimi Code）`），具名 `-highspeed` 拆出 `fast` 档；非 `kimi-code/` 自定义 provider 加 `kimi-custom:` 命名空间隔离（不套用官方价目） | `kimi:` 加 `[time, agentId, usageScope, rawModel, inputOther, cacheWrite, cacheRead, output]` |
| oh-my-pi（PTY JSONL） | `type === "message"` 且 `message.role === "assistant"` 的 `message.usage`（`input` / `cacheWrite` / `cacheRead` / `output` / `reasoningTokens`）；归入 `providerId: "omp:<provider>"`（空 provider 为 `"omp"`），UI 显示 `<Provider>（oh-my-pi）` | `omp:` 加 `[record.id, timestamp, providerId, modelId, ...tokens]`（避免会话内短 ID 跨会话撞号并保持 fork 去重） |

Codex 读取同一原生会话的全部物理分段（含 `.jsonl.zst`），每段先按续跑同一判据核对 `session_meta`：必须是该原生会话的用户主会话，记忆整理、审查、subagent 与内部线程不计。分段整段读完，不按 history_base 的 `end_byte_offset` 截断：续接分段与分叉尾部里的请求都真实发生。

Codex 去重键不含会话 id，是有意的取舍：fork 若复制了父会话的 token_count，复制品与原件同键，只计一次。代价是两个不同会话的首个请求若五项计数完全相同会被当成一次。首个请求的 total 等于 last，输入、缓存、输出与 reasoning 同时相同的概率极低。读取 cursor 按物理文件路径记；同一原生会话若被两个项目的来源引用，归属取决于先读到的一方。早于任务建卡时间（复用外部会话的先前工作、fork 复制的父会话内容；Antigravity 按 `created_at` 秒级精度向下对齐）或超出保留期的记录不计。Cursor（不打开其 `store.db` sqlite，导出 `.jsonl` 无逐请求用量）、ACP 型 omp（无原生 `.jsonl` 转录）以及缺少可核验逐请求用量的来源继续只给覆盖提示，不计 token。

**等效 API 价格**是 tokens × 内置价目快照，不是账单：Coding Plan 不按 token 计费，原生转录里也没有美元数。Claude Code 自己的 cost 同样是本地按标价估算，只经 statusline / OTel 暴露。规则如下：

- 价目在 `daily-work-progress-token-usage-pricing.ts`，按具体模型 id 记录每类 token 的 $/MTok，并附 as-of 日期与官方页面地址（Anthropic pricing、OpenAI API pricing、Google Gemini API pricing、Moonshot Kimi pricing）。日期带后缀的快照 id 与 Antigravity 推理档后缀（`-(?:tiered-)?(?:minimal|low|medium|high|xhigh|max)`）按同型号同价。`opus`、`latest`、`kimi-for-coding`、`gemini-pro-orchestrator*` 这类会随上游漂移的别名不进价目。
- 档位规则：
  - fast / ultrafast：Anthropic 页面只列出 input/output，缓存类按同一倍率推算；OpenAI 直接取 Fast 档，且 `gpt-6.2-sol` / `gpt-6.2-astra` 的 Ultrafast 档截至 2027-02-28 按 3× 标准档估算（2027-03-01 起调至 6×，待届时更新）；Moonshot `k3.1-pro-highspeed` 取官方 2x 高速档（cache read 仍为 `$0.20`）。
  - 长 prompt：Haiku 5.5 超过 100K，OpenAI 超过 272K；Google Gemini 4 与 Moonshot Kimi 全上下文统一定价（无长 prompt 加价）。
  - US-only inference：`inference_geo` 不是 global 时按 1.1 倍。
  - 缺少写入时长细分的 cache write 按较短的一档计价。
- 未收录的模型照常统计 token，费用不计入，并在覆盖提示中列出模型 id；此时显示的费用是下界。
- 费用在读取时换算。更新价目快照与 asOfDate 后，新价目对已有用量回溯生效。
- 资源 journal（`task-agent-conversation-model-token-usage-journal-recorder.ts`）仍只记 harness 自报的 cost，不受本统计影响。

**格子图**按工作日显示近 53 周，每周从周一开始，桌面完整显示，手机横向滚动并默认停在最近几周。着色可在「等效费用 / token 总量 / 仅输入与输出」之间切换，设备本地记住选择。仅输入与输出包含 cache write、不含 cache read。色阶为主题强调色与底色混合的单色相五级：零值一级，非零日按四分位分为四级。早于最早记录的日子显示为无记录。每格 hover 显示日期与三种度量，并附屏幕阅读器用的表格。

**存储**：token 是可从原生转录重建的派生数据，存在运行时 HOME 的 `daily-work-progress-statistics/token-usage-v2.sqlite3`。schema 升级时换新文件从头回填，不做迁移。

- 表：
  - 逐请求 64 位去重键：保留 402 天。
  - 每个物理文件的读取 cursor。
  - 分钟聚合与任务会话分钟聚合：保留 48 小时，供滚动窗口与卡片近期估算成本（默认 1 小时，可调 5m–48h）。
  - UTC 15 分钟聚合：保留 402 天。时区偏移与日界线都是 15 分钟的整数倍，任何一桶都不跨工作日。
  - 任务会话生命周期聚合（`task_session_lifetime_buckets`）：保留任务下各直接管理会话的累计用量与 `attribution_scope`（区分 `direct_managed_session` 与 `agent_spawned_subagent`），供 Task Card 与显式 `--include-estimated-cost` CLI 查询，不随 402 天窗口裁切。
- 写入用 better-sqlite3 `timeout: 0` 加 `BEGIN IMMEDIATE`，忙时异步退避，WAL。同一事务里先插去重键，只为新插入的请求累加聚合，cursor 按读取时的原值比较后才前移。因此崩溃、重启、多个运行时并发读同一份转录都只计一次。
- 读取窗口固定 1 MiB，不随本轮剩余预算缩小。长过窗口的行在 16 MiB 以内仍整行读取，更长的才跳过并计入覆盖提示。扫描超长行的字节也计入预算。
- token 采集在已确认统计 JSON 的锁和进展采集的串行链之外运行，只读本轮已确认的来源清单快照。进展刷新失败时照常采集，庆祝领取不等它。两次采集至少间隔 1 秒，进展回填按 200ms 调度时也一样。每轮最多读 4 MiB：活会话优先，其余轮转回填。
- 来源的转录文件缺失或读取失败时，只给覆盖提示，不算待回填，也不占回填优先名额，之后随轮转重试。Claude 按 `subagents/` 完整目录树（含嵌套子目录）的 `dev:ino:mtimeNs:ctimeNs` 签名检测增量变化，任意子目录新增文件即重新递归列举；Codex 分段在来源路径变化或每 10 分钟重新列举，列举失败的结果不缓存。
- **跨机 Token 用量汇总**：当存在已配对对端实例且查看「全部项目」时，本机 runtime 经 `PeerKanbanInstanceDailyWorkProgressTokenUsageFanout` 对各已配对实例发起单跳只读扇出（`dailyWorkProgressStatistics.getTokenUsageSummary`，`read("instance")` 白名单；对端入口请求直连本机服务，绝不二次转发）：
  - 聚合方显式传入自己的 `workDayStartMinuteOfDay`、`dateKey` 与 `timeZone`，各对端临时按该日界线计算投影且不改动自身持久化设置；
  - 原始桶（`today`、`todayByProvider`、`recentMinuteBuckets`、`dailySeries`）按键合并，`coverageStartDateKey` 取最早日期，`sevenDayAverage` 在合并后的 `dailySeries` 上重算；
  - 内存保留 15 秒短缓存与并发在途合并，并将最近一次成功响应节流落盘到 `~/.cline/kanban/peer-kanban-instance-access/peer-token-usage-snapshots/<peerId>/global-summary.json`（`0600`）。对端离线或超时时：同工作日完整沿用快照，跨工作日仅并入历史 `dailySeries` 与 24 小时滚动窗口；一旦观察到 HTTP 401 撤权或移除配对，按 `purgeGeneration` 立即删除快照并丢弃在途旧响应；
  - 尚未升级的老版对端返回 `403/404/426` 时按配置代次与连接代次进入 5 分钟内存冷却，重连或改配置后自动重探；
  - 严格遵守 Quota-Blind 隔离，跨机载荷只包含 token 用量、等效 API 费用与设备状态，不携带订阅剩余配额、刷新倒计时或账号标识；
  - Web UI 在存在已配对对端且处于「全部项目」时提供「全部设备 / 仅本机」切换（本地记住选择）与各设备在线/离线缓存状态条；右侧「任务流转与人工 prompt」继续维持本机口径。
- 「全部项目」只汇总当前已登记的项目，与进展三项口径一致；覆盖起点与 7 日均只看所选范围自己的记录。
- 汇总在 SQL 里先按项目范围合并。两天以前的部分按 6 小时对齐的分界缓存，只在回填写入更早的数据或其他运行时提交时重算，实时写入只重算最近两天。
- 库打不开时只停用 token 区块：建库时被其他运行时短暂锁住，下一轮重试；其他错误（例如原生模块 ABI 不匹配）本次运行内不再重试。

## 任务卡片估算成本的口径

卡片、悬浮提示和详情面板显示直接管理会话与已采集子代理的合计，悬浮提示和详情分列两部分。历史任务也按同一口径计算，金额可能增加，不代表出现了新的请求。

- 接口中的 `totalEstimatedCostUsd`、请求数和 `coverage` 保留直接管理会话口径，`scope` 保持不变。任务及会话的可选字段 `agentSpawnedSubagentUsage` 提供独立小计。
- 子代理覆盖 Claude Code（含嵌套目录和 Workflow）、Antigravity 和 Kimi，以前述采集范围和回填进度为准。Codex 和 OMP 等未采集的子代理费用不计入合计。
- 新版运行时没有子代理记录时返回零值小计，界面用「—」表示没有记录。旧版对端缺少小计时只显示直接会话费用，并注明对端未提供子代理费用。
- 任一部分有未定价用量时，已知费用是下界，显示「≥」。没有可计价金额时显示「未定价」。会话覆盖数只统计直接管理会话。

卡片汇总整个任务的全部托管会话，Claude Code 状态栏只统计当前会话。看板会对复制到 fork 的历史用量去重，也不计入建卡前的用量，因此两处金额可能不同。

## 数据与接口

统计持久文件位于运行时 HOME 下的 ~/.cline/kanban/daily-work-progress-statistics/confirmed-work-progress-statistics.json。保存统计事实、转录读取偏移、覆盖状态和成就领取标记，不保存人工 prompt 正文。任务移列账本仍然是移列的真相源。

采集器按全局已提交事件序号追赶账本，按受限字节预算增量读取转录。历史读取主动让出事件循环；活会话与历史读取各有配额，坏文件不能阻塞其它项目。空闲时每 2 秒检查增量，统计变化经既有 runtime state stream 推送版本失效信号，浏览器不轮询。

- dailyWorkProgressStatistics.getSummary：日期、时区及可选项目 → 三项统计、历史比较、里程碑、最近成果、覆盖状态。
- dailyWorkProgressStatistics.claimCelebrations：原子领取已生成的实时庆祝事件，防止多页面和重启后的重复反馈。
- dailyWorkProgressStatistics.getTokenUsageSummary：同一请求 → 今日分项与按 provider/套餐拆分、7 日均、近 24 小时分钟桶、约一年工作日序列、价目快照日期与覆盖提示；`generatedAtEpochMs` 是浏览器滚动窗口的锚点，不读设备时钟。
- dailyWorkProgressStatistics.setWorkDayStart：保存共享日界线。
- daily_work_progress_statistics_updated：全局版本失效消息；客户端按当前选择重新读取统计。可选 `changedParts`：只有 `token_usage` 时只重读 token 区块，不重读进展或领取庆祝；token 变化的推送按 15 秒合并。

## 验证

领域测试覆盖日界、夏令时、任务世代、重复流转、零活动日、历史不足、双表示和持久化领取。隔离 HOME 的集成测试贯通真实移列账本、原生转录、HTTP 和重启恢复。浏览器测试覆盖桌面与手机的 overlay 展开、工作区位置和尺寸不变、短视口内部滚动、8 秒收起、手动保持、焦点、切换范围与成果导航。

真实部署后的 PTY/hook 来源、运行时与浏览器的实际推流、自然工作中的计数及视觉表现，另通过本任务注册的部署后验证观察。

## 采集成本与读取复用

`daily-work-progress-collection-cost-window-sample` 诊断通道按 60 秒聚合，沿用诊断日志的大小轮转与保留上限。
阶段字段记录调用、失败、经过时间、同步计算经过时间、实际读取字节与写盘次数；计数器记录回执比较及 Codex 目录枚举。
token 采集单独计为 `token_usage_refresh`，下分转录读取、记录折叠、库写入、库查询与投影阶段，计数器另记新插入、重复与跳过的超长行。
异步阶段包含 I/O 等待和嵌套阶段，阶段时间不能相加，也不能作为该阶段的进程 CPU。日志不保存 prompt、文件路径或逐条转录，
运行时实例 UUID、origin、journal 写入进程及启动时间用于跨实例、跨重启归属。

回执读取复用现有 `ParsedPersistedJsonFileReadCache`：每次检查 dev/ino/size/mtimeNs/ctimeNs，读取前后指纹一致才保留派生索引。
索引先按任务及首次绑定的实际目标会话分组，再按正文哈希保存排序后的确认时间，只对原生候选输入二分查询。
原有 ±5 秒闭区间、`delivery_failed` 排除、旧回执目标回退和同文后续真人输入规则不变。
缓存只保留哈希与时间，最多 32 个项目、262,144 条回执；超限按最近使用顺序淘汰，下一次重新读取。

Codex 缓存每个 collector 独享，最多保留 1,024 个已验证分段头、2,048 个目录和 65,536 个目录项。
每轮检查分段 dev/ino/size/mtimeNs/ctimeNs，也检查已发现的每一级目录，深层日期目录变化会局部重新枚举。
稳定文件跳过正文和分段前缀，稳定目录跳过 `readdir`；父段仍逐轮核对身份、字节边界、累计 ordinal 和唯一性。
替换、截断、同尺寸重写、歧义或验证失败触发失效并重新核验；缓存不落盘，重启后重新验证。
不含可确认 `session_meta` 的旧 Codex 文件继续走原读取路径。

以下独立开关均在运行时进程启动时设置为 `1` 后关闭对应功能；未设置时启用：

| 环境变量 | 作用 |
| --- | --- |
| `KANBAN_DAILY_WORK_PROGRESS_COST_RECORDING_DISABLED` | 关闭成本刻度及窗口定时器 |
| `KANBAN_DAILY_WORK_PROGRESS_RECEIPT_LEDGER_CACHE_DISABLED` | 每轮重新读取并构建回执索引 |
| `KANBAN_DAILY_WORK_PROGRESS_RECEIPT_INDEX_DISABLED` | 恢复原逐条过滤回执路径，独立保留回执文件读取缓存 |
| `KANBAN_DAILY_WORK_PROGRESS_CODEX_HISTORY_CACHE_DISABLED` | 恢复原 Codex 目录枚举及前缀读取路径 |
| `KANBAN_DAILY_WORK_PROGRESS_CANONICAL_RECORD_PERSISTENCE_DISABLED` | 恢复原事实来源扩展字段及来源对象键顺序，便于独立回退规范化写入 |
| `KANBAN_DAILY_WORK_PROGRESS_TOKEN_USAGE_DISABLED` | 关闭 token 用量采集与 SQLite 存储，token 区块显示已关闭 |

统计持久 schemaVersion 仍为 1；每轮继续在文件锁内重读、解析并校验统计文件，内容无变化不写盘。
事实仅写既有持久契约字段，来源对象键顺序与 schema 一致，避免后续发现周期仅为清理扩展字段或重排键而写盘。
单飞、历史 200 ms / 稳态 2 秒调度、256 KiB 读取预算、账本分页预算和来源公平轮换保持原有约束。

可复现实验入口是 `scripts/daily-work-progress-performance-experiment.ts`（经 `node --import tsx`），
`generate` 生成持久语料与 SHA-256 清单，`run` 在独立 HOME、真实账本 worker 和只读 HTTP 采集宿主中记录历史追平及完整稳态窗口。
`scripts/run-daily-work-progress-performance-pairs.mjs` 对冻结模块执行五对交替 AB/BA，保存每次 argv、模块摘要、退出码、原始日志和失败。
该采集宿主隔离测量服务成本，完整运行时的 HTTP/tRPC 接线另由集成测试覆盖；真实部署的自然负载仍需 PDV 观测。
