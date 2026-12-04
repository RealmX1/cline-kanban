# 状态、告警与报错的长期留存

## 背景

Kanban 有一批组件状态、warning 和报错只短期保存，或者被覆盖、被裁剪、只出现在终端里。事后排查时证据已经没了，用户也看不到之前发生过什么。起因是 7d52d 调研：Queue 投递记录的终态条目只保留 24 小时；运行时 stderr 指向启动它的 Terminal 窗口（`/dev/ttys000`），`tui-freeze` 等诊断事后读不到。用户要求做一次全局盘点，并给出系统性的留存方案（任务 9f9fb）。

本文记录盘点结论、三层留存模型、各自的保留策略与读取入口，以及尚未处理的后续项。

## 不变式

- **任务告警档案只用于观察与取证，任何运行时决策都不得读它。** session summary 仍是唯一真相源。档案是事件流，不是状态快照，不能用来恢复会话或判断存活。
- 留存写入一律 best-effort：失败不影响被记录的业务路径，但必须**计数并在 stderr 留痕**，不能静默。
- 诊断文本落盘前**先脱敏、再限长**（经 `redactSecretShapedSubstringsInCommandLineText`；先截断会让截点之后的半截密钥逃过整段匹配的正则）。这包括异常退出的屏幕尾部和 Codex app-server stderr 尾部（用户决定：脱敏后进入诊断 journal，随 journal 的保留窗口老化）。结构化数据按字符串叶子逐个脱敏，不对整段 JSON 跑正则。
- 只读的观察入口（`kanban diagnostics retention`、CLI 离线回落）不得有副作用：档案以只读方式打开，库不存在时不新建，不执行上限清理。
- 留存产生的旁路文件不放进 workspace 目录：重复项目合并会逐个检查 workspace 目录里的文件，遇到不认识的就拒绝合并。
- 测试与隔离实例必须同时隔离下列根目录。`test/vitest-setup-diagnostic-event-journal-isolation.ts` 已全部隔离，`dev:full` 默认隔离档案、stderr 镜像与关系账本。
  - `KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR`
  - `KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR`
  - `KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT`
  - `KANBAN_UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT`
  - 通知档案根
  - `KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT`

## 三层模型

### L1 诊断留存

**运行时 stderr 镜像**（`src/diagnostics/runtime-process-stderr-mirror.ts`）

- 只有起服务的调用（`shouldAutoOpenBrowserTabForInvocation`）才在 `src/cli.ts` 的 `run()` 里安装。它在进程级拦截 `process.stderr.write`。所有 `emitLine` 类 logger 和 Node 的 `console.*` 最终都走这里，调用点不用迁移。
- 每行加 ISO 时间戳，剥离 ANSI，`\r` 只取最后一段，处理跨 chunk 的半行，防重入，每秒最多 200 行（超出的计数，之后补一行说明）。
- 用 `openSync`/`writeSync` 同步写：fatal 写完就退出，异步缓冲会丢。
- **不镜像 stdout**：远程口令只打印到 stdout。
- 落点：`~/.cline/kanban/runtime-process-logs/<进程启动时刻>-pid<pid>-p<port>[.N].log`，文件 0600。
  - 每段第一行是 JSON 文件头：pid、启动时刻（与 journal 的 `journalWriterProcessStartedAtIso` 同源）、版本、argv（已脱敏）、cwd。
  - 监听成功后追加 `[stderr-mirror] runtime_listening {"port","url","runtimeProcessInstanceId"}`，补上心跳注册表 20 分钟过期后丢失的「实例 ID 到 pid」映射。文件名里的端口在开段时取值；启动途中换过端口时，监听成功后会换到带真实端口的新分段，读取侧按「整次运行」归组，取该进程最新一段的端口。
  - 进程退出（及卸载）前同步补写没有换行结尾的半行和「上一秒被限速丢弃了 N 行」的说明。
- 保留策略：30 天下限，512 MiB 软预算，2 GiB 硬上限。启动时、之后每 6 小时，以及每次换段时执行。多个实例共写同一目录：每个仍存活进程的最新分段一律不删（pid 被复用时最多让一段旧日志多留一轮）。
- 同时开启 `process.report.reportOnFatalError`，覆盖 OOM 这类 JS 层接不住的原生 fatal。报告默认含全部环境变量（API key、远程模式的 `KANBAN_INTERNAL_AUTH_TOKEN`），因此只在支持 `process.report.excludeEnv` 的 Node 上开启并排除环境变量；报告写在 `fatal-reports/`（0700），保留最近 20 份。
- fatal 输出改为带 stack：`formatCliFatalErrorText`。

**统一留存原语**（`src/diagnostics/retained-append-only-file-segments.ts`）：分段文件只追加、从不 rename。保留策略分三档：

| 档 | 含义 |
|---|---|
| `minRetainDays` | 最后写入在这么多天以内的分段不因软预算删除 |
| `maxTotalBytes` | 软预算，超出时从最旧的删，但不越过天数下限 |
| `hardCapBytes` | 硬上限，超出时才越过下限；此时写一行 `[diagnostic-retention] retention_floor_breached` 并按来源计数（见 retention 报告的运行时计数） |

**诊断 journal**（`src/diagnostics/rotating-jsonl-diagnostic-event-journal.ts`）

- 布局改为 `<root>/<channel>/<YYYY-MM-DD>[.N].jsonl`，按 UTC 日分段，单段超过 8 MiB 就在当天另起一段。
- 早期的 rename 链轮转依赖进程内缓存的文件尺寸。多个进程共写时，一个进程轮转后，另一个进程的缓存就过时了，会提前再轮转一次，悄悄压缩保留窗口。新布局下多个写入方最坏只是让某一段稍大。
- 每行用**一次** `write`（O_APPEND）落盘，多个进程追加同一段时行与行不会交错。不能用 `fs.promises.appendFile`：它按 512 KiB 分块写，大记录会被别的进程的行插进中间。新建的分段 0600。
- 早期布局的文件（`<channel>[.N].jsonl`）仍经 `listExistingDiagnosticEventJournalShardFilePathsOldestFirst` 按原顺序读取，并纳入同一保留策略：总量超出软预算时它们最旧、最先被删；没超预算时会一直留着。两个没有写入方的通道从不执行保留策略，旧文件同样留着。需要时可以手工删除。
- 三档保留策略（`DIAGNOSTIC_EVENT_JOURNAL_RETENTION_POLICY_BY_CLASS`）：

| 档 | 下限 | 软预算 | 硬上限 |
|---|---|---|---|
| `trip_wire`（排障绊线，默认档） | 30 天 | 40 MiB | 200 MiB |
| `high_frequency_window_sample`（每 30 秒一个窗口的性能采样） | 14 天 | 64 MiB | 256 MiB |
| `statistics`（资源占用、模型用量、工具调用等事后统计） | 21 天 | 104 MiB | 512 MiB |

- 自称为统计而留的 `model-provider-usage` 与 `task-assistance-routing` 已归入 `statistics` 档。
- 磁盘上界（23 个通道：9 个 `trip_wire`、5 个 `high_frequency_window_sample`、9 个 `statistics`）：软预算合计约 1.6 GiB；只有每个通道都在下限天数内写超软预算时才会逼近硬上限，合计约 7.5 GiB（早期布局约 1.4 GiB）。实际占用看 `kanban diagnostics retention`。
- 写失败按通道计数：第一次失败及之后每 100 次，在 stderr 留一行 `[diagnostic-event-journal] write_failed`。
- 通道清单 `ALL_DIAGNOSTIC_EVENT_JOURNAL_CHANNELS` 由 `Record` 推出，漏登记新通道时编译期就会报错。
- 两个当前没有写入方的通道（`rvf-late-native-closeout-prompt-acceptance-automatic-recovery`、`codex-native-control-socket-request-diagnostic`）保留名字：历史文件仍按它们读出，文档也仍在引用。

**异常退出证据**

- `task-session-abnormal-exit` 从只记 Codex 扩到所有 PTY agent，记录退出前最后 40 条逻辑行（≤16 KB）：先按 xterm 软折行（`isWrapped`）拼回逻辑行、整行脱敏，再截断（`src/terminal/abnormal-exit-terminal-tail-text.ts`）。Ink 类 TUI 自己硬折行，这类折断无法还原，属于脱敏正则本身的覆盖边界。
- ACP 子进程自己退出时，把 stderr 尾部写进同一通道。
- Codex app-server 的 stderr 日志随本代启动目录一起删除。异常收场时，删除前先多读一段余量、整体脱敏、再截到 16 KB 并丢掉开头残行，写进 `codex-app-server-abnormal-exit-stderr-tail` 通道（`codex-app-server-stderr-log-tail.ts`）。

**外部日志单点轮转**（`src/diagnostics/externally-appended-diagnostic-log-rotation.ts`）

- 覆盖以下日志：PTY host 日志、PTY host 外层启动进程的 stderr（`p<port>-agent-session-pty-host-launcher-stderr.log`，此前 stdio 是 ignore）、PTY 恢复与 spawn 归属 history、hook 最终投递失败日志、会话启动诊断日志。
- 这些写入方每次写都按路径重新打开文件。运行时在启动时和之后每 6 小时，按大小（16 MiB）把它们 rename 成 `.rotated-<时刻>`。**写入方都不用改，也不改 host-process 代码**，避免改变 PTY host 的 build identity、触发换代。
- 轮转出来的文件至少保留 90 天；hook 投递失败是丢投的唯一证据，至少保留 365 天。

**tRPC 内部错误**：两个 HTTP 入口（本机与来访实例）统一加 `onError`（`src/server/trpc-internal-server-error-diagnostic-logging.ts`）。只记 `INTERNAL_SERVER_ERROR`，带 procedure 路径和原始异常的 stack，不记 input，写进 stderr 后由镜像落盘。

### L2 任务告警与失败档案

`src/task-incident-event-archive/`，SQLite worker 结构照抄通知档案，但库与表完全独立。库文件：`~/.cline/kanban/task-incident-event-archive/task-incident-events.sqlite`。

- **留存（用户决定）**：随任务长期保留；不按时间删除，暂不设总量上限；任务被永久删除后照样保留。上限留了配置：在档案目录写 `retention-policy.json`：`{ "maxTotalContentBytes": <字节数> }`，重启运行时或每写入 500 条时生效，从最旧的删起，并做增量 vacuum。积累速度用 `kanban diagnostics retention` 观察。
- **写入口**：`recordTaskIncidentEvents`（`task-incident-event-recording.ts`）。它补齐记录方实例 ID 与端口，消息限 4 KiB、details 限 32 KiB（按 UTF-8 字节），先脱敏再限长（details 逐个字符串叶子脱敏），fire-and-forget；逐条构造，坏一条不连坐同批；失败计数并在 stderr 留痕。档案的内容体积与上限也按 UTF-8 字节计。
- **eventId 是确定性的**：summary 边沿按（workspace、任务、会话、代、字段、值指纹）生成，同一代同一值不论被观察几次、被几个进程观察，都只入库一次；显式事件按内容与发生时刻生成，重放也只入库一次。
- **边沿观察器**（`task-incident-summary-edge-observer.ts`）：
  - 挂在 `runtime-state-hub.ts` 的 `queueTaskSessionSummaryBroadcast`，与「停止生成响应」观察器并列。这里是三条 summary 流唯一的汇聚点，而且在「0 客户端提前返回」之前，和有没有人在看页面无关。**不挂在 `updateSummary` 漏斗里**。观察器只读 summary，判断 liveness 一律经 `resolveSessionFacets`。
  - 记录的边沿：
    - `warningMessage` 出现、换成另一个原因、清除；
    - `reviewReason` 进入 error / exit / interrupted / idle_stall / manual_review（退出码 0 的 exit 记为 info）；
    - 每一代首次出现非 0 的 `exitCode`；
    - liveness 进入 failed，或进入 interrupted（且 reviewReason 没有覆盖时）；
    - `connectionRetry` 重试期的开始与结束；
    - 自动失败续跑的 episode 或阶段变化（因此 episode 文件被新一轮覆盖时，历史也不丢）；
    - 回收失败原因；
    - 原生对话持久化观测；
    - 对话被 harness 后台会话占用。
  - 水合（进程重启后从 sessions.json 恢复）的 summary 只播种基线、不记事件；ACP 等会话服务里已有的会话同样只播种。没有播种过的会话是本进程新起的，对照空基线，首条广播就带着的失败（例如 spawn 立即失败）照样记下。
  - 同一字段同一值在同一代内只记一次（「代」= `runtimeSessionIncarnationId`，缺失时退回 `startedAt`；都没有时不做同值去重）。告警「出现」与「换成另一个原因」视为同一字段：同代 A → B → A 不记第二次 A。
  - 每个任务每分钟最多 30 条，超出的合并成一条 `incident_events_suppressed_by_rate_limit`（带被压掉的条数与最后一条的种类），在窗口结束时由定时器结算，不等下一条告警。
  - 侧会话的事件归到宿主卡片（`taskId`），会话本身记在 `conversationSessionId`。shell 终端（`agentId=null`）不记。
- **显式记录点**（观察器看不到的失败）：
  - worktree 建好了，但之前保存的任务改动没能自动恢复：此前只弹一个 toast（`workspace-api.ts` 的 `ensureWorktree`）。
  - 输入被接受后自动挪卡到 In Progress，重试 3 次后放弃：此前静默（`runtime-state-hub.ts`）。
  - 程序化消息的真实投递结果写入注入账本失败：此前被 `.catch(() => {})` 吞掉。随后启动清扫会把这条记录判成失败，已送达的消息就显示成「失败」（`task-chat-message-send-across-session-transports.ts`）。
- **读取**：
  - tRPC `runtime.getTaskIncidentHistory`，只读分页、新到旧。已在来访实例 procedure 分类里登记为 `read`。查询范围（`task-incident-history-query-scope.ts`）：本项目加上已合并进来的重复项目；只返回卡片创建之后的事件——档案按短 ID 归属并长期保留，旧卡永久删除后复用同一短 ID 的新卡不会看到旧卡的告警。
  - CLI `kanban task incident-history --task-id --project-path [--limit --before-sequence]`：运行时不在线时以只读方式直接读档案，结果里标明 `querySource`。离线回落不读看板（读看板可能顺带触发快照投影恢复写入），因此不按卡片创建时刻过滤。
  - 界面：任务详情工具栏的「告警」浮层（`task-incident-history-panel.tsx`），与「问答」并列，展开时才拉取，可以「加载更早的记录」。Done 卡的只读工作台同样可用。
- **生命周期**：
  - 重复项目合并时，档案随任务改挂到目标 workspace（`migrateWorkspace`，幂等）。迁移失败不阻断合并，但会留痕；读取时也会把已合并的来源项目一并纳入，历史不会从正常入口消失。
  - 运行时优雅关停时有界等待（3 秒）档案落盘并关闭，关停过程中批量产生的事件（会话中断等）不随 `process.exit` 丢失。
  - 跨实例认领之后，历史首版仍留在原实例。

### 数据丢失缺陷与防覆盖

- **会话回收期限**：常规写入原本按数组尾部裁剪，一条存续很久的 live 期限会被后来的 200 条记录挤掉。现在常规写入与迁入合并共用 `capReclamationRecordsKeepingUnsettledDeadlines`，只裁终态记录。
- **恢复期暂存的 harness 通知**：超过每任务 20 条、每 workspace 200 条时，此前被 slice 掉的恰恰是还没投递的正文。现在超额部分转存到 `~/.cline/kanban/restoration-deferred-harness-generated-prompt-overflow/<workspaceId>/overflow.jsonl`，并在 stderr 留痕；每任务的转存条数记在同目录的 `overflow-counts.json`（一个任务没有暂存记录时到来的第一条通知开启新一轮、计数归零；放行失败写回不开新一轮）。列表接口返回 `overflowedNotificationCount`，横幅会显示「另有 N 条超出暂存上限」；轮询只读计数小文件，不读只增不减的转存正文。
- **解析失败后被覆盖**：五个 fail-open 的 store 在 JSON 损坏或 schema 不符时降级为空集合。降级之前，`preserveUnreadablePersistedJsonFileBeforeFailOpenFallback` 先把原文**复制**到 `~/.cline/kanban/unreadable-persisted-state-preservation/<原文件相对数据根的目录>/<文件名>.unreadable-<时刻>.json`。用复制而不是改名，是为了让要求完整读取的路径仍然如实失败；同一份损坏内容每个进程只另存成功一次，另存失败的下次还会再试。
  - 涉及的 store：回收期限、待答决策、暂存 prompt、exploratory findings、提交来源。
- **高价值吞错点**改用 `reportSuppressedFailure`（`src/diagnostics/suppressed-failure-reporter.ts`）：按调用点计数，第一次必写，之后每分钟至多一行。目前覆盖卡片字段落盘失败（两处）和 stall 扫描整轮失败。不追求清理全部空 catch。

## 观察与读取入口

| 命令 | 内容 |
|---|---|
| `kanban diagnostics retention [--json]` | 各 journal 通道（含尚无记录的）、stderr 镜像、fatal 报告、外部日志族、任务告警档案的文件数、体积、最早与最新记录、保留窗口内日均字节、近 24 小时增量（上界：最后写入落在 24 小时内的文件整份计入）、保留策略；档案还会给出事件数与近 24 小时条数。运行时在线时另附它的进程内计数（本机只读 procedure `runtime.getDiagnosticRetentionProcessCounters`）：journal 写失败、保留下限被突破、档案写入失败、吞错调用点、stderr 镜像状态与限速丢行数；离线时注明不可用 |
| `kanban diagnostics runtime-process-logs [--runtime-port N] [--tail N] [--grep 文本] [--list]` | 某端口最近一次运行的 stderr 镜像尾部（不能叫 `--port`：根命令的同名选项会先把它吃掉） |
| `kanban task incident-history` | 本任务的告警与失败历史 |

## 盘点结论（2026-11-28，ws-b 真实数据只读核对）

数据目录建于 2026-11-27 13:01，下表为约 16 小时的积累量。

| 类 | 项 | 原状 | 处理 |
|---|---|---|---|
| 诊断 | 各领域 stderr logger（约 170 处）、fatal | 只进 stderr、不带时间戳；fatal 不带 stack | L1 镜像 + fatal 带栈 + fatal report |
| | 诊断 journal（16h 写了 28 MB） | 按字节轮转，窗口 4–9 天且无法观测；多写者竞态 | 按日分段 + 三档策略 + retention 报告 |
| | 会话启动诊断、hook 投递失败、PTY host 日志与 history | 无轮转 | 外部日志单点轮转 |
| | Codex app-server stderr | 退出即删 | 异常收场时留尾部 |
| | 非 Codex agent 与 ACP 的异常退出 | 不留屏幕或 stderr | 扩到全部 agent |
| | PTY host 外层启动失败 | stdio ignore | launcher-stderr 日志 |
| | tRPC 内部错误 | 只有 toast | `onError` |
| 用户可见 | summary 的 `warningMessage` / `reviewReason` / `exitCode` / `connectionRetry` / 回收失败 / 原生持久化观测、自动失败续跑 episode | 单槽覆盖，或只在内存 | L2 边沿观察器 |
| | worktree 改动恢复失败、挪列放弃、注入账本结果写入失败 | 只有 toast，或被吞掉 | L2 显式记录点 |
| 封顶 / 过期 | 回收期限（16h 113 条，上限 200） | 可能裁掉 live 期限 | 已修 |
| | 暂存 prompt | 裁掉未投递的正文 | 已修 |
| | Queue（24h） | 到期或超额即丢 | 已由 7d52d 改为热工作集 + 按任务只追加的历史（`24c262d`） |
| | 待答决策 200、PDV 全局 20 组、心跳 20 分钟 | 到期或超额即丢 | P2（见下） |
| 无界增长 | 可恢复 hook 投递（16h 78 条 158 KB，每 15s 全量重读）、今日统计（每 2s）、结案扫描（每 15s）、PDV attempts | 周期性全量重读 | P2（见下） |
| | 5 个 fail-open store | 解析失败后被覆盖写 | 已修（复制另存原文） |

已经妥善的：

- exploratory findings 的分级裁剪；
- 来访访问日志（按月，保留 12 个月）；
- PDV 自然使用观察（从封顶容器里拆出单独存）；
- `failureHistory` 记录内历史；
- 结案回执（只写一次）；
- 关系账本与通知档案（SQLite 只追加）。

## 后续（P2，另建任务）

以下四项合并为一个后续任务（0324f），统一调研、出一份方案、分里程碑实施；用户认为拆成多个任务会让任务之间沟通困难、造成缺漏。

1. 封顶 store 的冷归档：以 7d52d 已落地的 Queue 历史（`src/state/queued-task-prompt-delivery-history-archive.ts`）为第一个实例，推广到待答决策、回收期限历史、PDV 分组、心跳实例档案。统一形态是「热工作集 + 按任务只追加的冷归档」：先追加归档、再移出热文件，崩溃最多造成重复，读取时按 recordKey 去重。
2. 无界存储的热冷分离与未结索引：hook 投递加去重墓碑优先，其次是今日统计、结案扫描、PDV attempts、注入账本。
3. 通知档案的预算与老化（16h 已 12 MB）；Electron 崩溃时持久化 `stderrTail`。
4. `warningMessageCode` 旁挂字段（让一个槽里的多类原因可分类）；写锁 inode 文件（16h 已 5.1 万个）的增长调查。

## 已知未修

- 重复项目合并只迁移白名单里的文件（`src/server/duplicate-project-consolidation.ts` 的 `supportedSourceFiles`），遇到其他文件就拒绝合并。白名单不含 `restoration-deferred-harness-generated-prompts.json`，而这个文件在暂存消息放行后写回 `[]`、不删除，所以暂存过消息的项目再也合并不了。本任务之前就存在；用户决定暂不修复，有需要时再处理。
- 7d52d 的 Queue 历史放在 workspace 目录下（`<workspace>/queued-task-prompt-delivery-history/`），重复项目合并同样会因不认识的条目拒绝，与本文「旁路文件不得放进 workspace 目录」的约定相抵触。本任务只记录、没有修改；P2 设计冷归档位置与合并迁移时一并处置。
- 告警档案的 SQLite worker 在真实打包产物（`npm run build`）里能否加载，没有单独验证：`scripts/build.mjs` 已复制 worker，用户决定不补跑打包态验证，部署后由 PDV 观察。
