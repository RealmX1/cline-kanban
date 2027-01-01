# 原生会话转录文档阅读

## 带来源的轨迹导出

从任务所属运行实例读取同一份稳定历史快照。独立分析需要同时了解作者和投递方式时，使用以下命令。

```bash
kanban task conversation-session inspect-history --workspace-id <本机项目ID> --task-id <任务ID> --session-id <会话ID> --level trajectory
```

输出为版本 1 的 JSON，`messages` 按时间排列。每条保留 ID、时间、协议角色、脱敏正文和来源。工具调用与结果通过调用 ID 对应。原生 `user` 只代表输入通道，分析作者请读 `provenance.author`。授权判断仍须回查用户原话和有效决定。单独把原生转录交给外部解析器时，解析器无法自动读取看板的独立证据。

输出不含隐藏推理、图片附件或投递凭据。正文经脱敏发生变化时会标出 `redacted` 并移除失去对应关系的片段区间。一次读取最多 32 页，遇到上限或历史不完整时返回 `truncated` 和原因。不要将部分轨迹当作完整会话统计。轨迹仍可能包含私有内容，仅在获授权的环境内使用。

默认缩略视图只附带作者类别。文档阅读器可展开来源，查看已有的发起人、来源项目与会话、用途、实际通道、尝试次数、重试所指的投递 ID 和分段范围。分析导出复用以下判据。

| 字段 | 解释 |
| --- | --- |
| `author`、`initiator` | 作者与发起者。人手动重试一条 Agent 来信不会改变原作者 |
| `method`、`transport` | 启动、即时、排队或原生输入，以及已知的传输通道 |
| `evidence`、`binding` | 作者依据和关联方式。`native_event` 代表原生事件，`delivery_window` 代表唯一时间窗匹配 |
| `deliveryIds`、`retryOf` | 此条消息对应的投递，以及手动重试前的投递 |
| `segments` | 混合消息的分段作者。按原正文的 UTF-16 偏移切片，范围含起点、不含终点 |

补证单独改变会话修订值，原消息 ID 保持稳定。旧离线缓存中仅凭协议角色生成的键入标记会暂时显示为未知。重新连线时若修订值不同，整页和旧游标一起替换。参见[投递与回执](queued-task-prompt-delivery-semantics.md#13-消息作者投递方式与原生回执)。

## 阅读范围

实现合同：按明确项目、宿主任务和所选会话读取持久转录，复用现有 Claude、Codex、OMP、Cursor、Kimi 适配器，覆盖主会话和侧会话。Agent 阅读入口使用 `TaskConversationTranscriptDocumentReaderPanel`；普通 shell 继续读取终端缓冲区。

范围外：实时追更、尚未落盘内容、隐藏推理还原、新附件解码或新转录适配器。沿用现有 Markdown、历史消息和附件提示能力。

## 快照与接口

`runtime.getTaskConversationHistoryPage` 增加可选 `transcriptReadConsistency`。省略或传 `strict_revision` 时保留严格文件版本核验；文档阅读显式传 `stable_snapshot`，不以运行实例的内存消息替代持久转录。

稳定快照截止于首次读取时最后一个 LF。未换行的尾记录等完整落盘并显式刷新后读取。游标绑定卡片 incarnation、所选会话、原生来源与路径，以及各文件的 device、inode、birthtime、固定前缀长度和 SHA-256；身份观测时间更新不会使快照失效。摘要按 64 KiB 分块计算，不把整份转录载入内存。

固定前缀之外允许追加；固定前缀被截断、改写，或文件被替换时拒绝分页。Codex `history_base` 的可核实祖先前缀在首次打开时一并固定，继续遵循明确父身份、工作目录、完整行截点和最多 32 段的限制。分支追踪和重复 envelope 消除沿用原实现。读取前后重新核验来源。

响应继续区分 `available`、`partially_available`、`unavailable`；不可用时通过 `unavailabilityReason` 区分 `binding_pending`、`source_unavailable`、`identity_mismatch`、`snapshot_invalid`，提示保留具体原因。刷新或分页失败保留已加载内容。

Claude 的文档历史沿当前分支回溯。遇到父节点为空的压缩边界时，优先追踪保留段尾 `compactMetadata.preservedSegment.tailUuid`，缺少该字段时使用 `logicalParentUuid`。若指定的段尾未落盘，保留缺失提示，避免改接其他分支。压缩摘要参与串联，但不展示正文。内部 API 请求副本不作为对话消息。旧版 Claude 缓存在首次在线刷新时重新加载。

文档保留原生用户和助手消息及其工具过程。在能核对任务与投递记录的历史读取中，Claude 回合中途的 `queued_command` 输入附件按原生输入显示，作者由投递证据决定。没有任务归属的读取继续忽略这种附件。

## 阅读交互

- 首次打开读取最新快照。临时返回终端时保留组件、快照、位置、搜索和展开状态。切项目或会话时隔离请求代际，拒绝迟到响应。
- “刷新到最新”获取新快照并定位末尾；“返回最新”只移动到已加载快照末尾。加载更早记录按新增高度补偿阅读锚点。
- 默认“全部记录”，另外提供“仅对话”“对话与工具”，通过既有跨浏览器 origin 偏好机制持久化。工具和可读推理默认折叠、逐条展开。
- 搜索仅作用于当前可见的已加载记录，界面同时显示已加载与匹配条数。手机滚轮按钮滚动当前阅读文档。
- 临时来源或网络错误最多自动重试两次，切换或卸载时取消旧重试。首次缺少绑定时，在原生身份或路径就绪后自动补读；已成功加载的快照不随元数据更新重取。

## 验收与验证入口

实现分为稳定快照、阅读交互、运行时集成三个切片。新增后端测试先复现旧实现拒绝追加、把半条尾记录当损坏；hook 测试先复现刷新丢内容、缺少重试和绑定恢复。对应回归由 guarded 测试及 Web UI 测试守护。

```sh
npm run test:guarded -- --project precommit-safe test/runtime/agent-session-history/task-conversation-history-page.test.ts test/runtime/config/user-interface-preferences-shared-across-browser-origins.test.ts test/runtime/codex-native-session-protocol/codex-native-conversation-history.test.ts
npm run web:test -- src/hooks/use-task-conversation-history.test.tsx src/components/detail-panels/task-conversation-transcript-document-reader-panel.test.tsx src/components/detail-panels/agent-terminal-panel.test.tsx src/runtime/user-interface-preferences-shared-across-browser-origins-store.test.ts src/runtime/user-interface-preference-migration-from-browser-local-storage.test.ts
KANBAN_RUN_NATIVE_TRANSCRIPT_DOCUMENT_BROWSER_CHECK=1 npm run test:guarded -- --project runtime-integration test/integration/task-conversation-transcript-document-reader-real-browser.integration.test.ts
npm run typecheck
npm run web:typecheck
```

浏览器集成用 Playwright 启动隔离 runtime、Vite、HOME、Codex 配置和数据目录，读取真实 JSONL。桌面 1440×1000 验主会话、手机 390×844 验侧会话，使用 xterm 备用屏 fixture，不连接真实 PTY。覆盖画面外历史、追加后翻页、手动刷新、终端断开、可见度、搜索、位置和手机滚轮。guarded HOME 隔离下可用 `PLAYWRIGHT_BROWSERS_PATH` 指定预先安装的浏览器缓存。

构建前解除 task 中 `dist`、`web-ui/dist` 指向主仓库的软链，显式设置 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY`；验证构建只写 task 独立产物。测试 Node 必须与隔离 runtime 所用的原生依赖 ABI 匹配，不重编共享安装。

## 部署后验证分析

| 行为 | 部署前证据 | 部署后待验 | 类型 |
| --- | --- | --- | --- |
| 追加稳定、尾行边界、替换和改写拒绝、分段与分支 | guarded 测试 | 无额外纯逻辑断言 | 不注册 |
| 可见度、展开、失败保留、绑定恢复、迟到响应 | hook 和组件测试 | 无额外纯逻辑断言 | 不注册 |
| 全屏、终端断开、主/侧会话、桌面和手机布局及滚轮 | 隔离 runtime 与 Playwright | 实际 agent 的持久身份和原生文件绑定，在部署后打包 UI 中仍能读取并保留位置 | guided_manual，供真实界面自然观察 |

定义位于 `docs/verification-definitions/task-conversation-transcript-document-reader.json`，按稳定 verificationId 幂等更新。只登记，不执行真实实例验证、不写 `verifiedAt`。兜底清理：`kanban verification cleanup --verification-id 1a175138-3d4f-4ee8-98e3-23c19e30d982`。没有临时插桩。

本次注册回执与 `verification list` 均确认：workspace `cline-kanban`、task `982d3`，共 1 项 `guided_manual`，清理模式 `automatic`，资产目录 `~/.cline/kanban/verifications/1a175138-3d4f-4ee8-98e3-23c19e30d982`。没有自动脚本，dry-run 不适用。后续 deployment record 预计挂载引导项 1 项、自动项 0 项；当前没有执行或勾选该验证。

## 本次实施验证结果

- guarded：70 项后端测试及 1 项隔离 runtime / Playwright 集成通过；集成同时覆盖桌面主会话、手机侧会话及手机滚轮。
- Web UI：6 个相关测试文件、146 项测试通过，含入口、历史 hook、阅读组件、偏好及任务详情回归。
- 根项目与 Web UI 的 typecheck、改动文件 Biome 检查、`git diff --check`、独立目录的完整构建通过。
- 本机共享依赖存在版本漂移；只在 task 的独立 `node_modules` 中采用与锁文件一致的 thread-graph commit `233d3e765405fd27df0499c6cb4916ee3566d86b` 产物。后端单元测试也在 Node 22 通过；真实 runtime / 构建使用与既有原生依赖 ABI 匹配的 Node 24，没有重编共享安装。
- 源码保留在当前 task 工作树，未创建提交、未部署。真实 agent 进程、正式打包界面和实际移动设备上的集成表现由已登记的部署后观察项承接。

## 旧会话的只读补证与批量核验

普通任务详情的文档阅读和 `runtime.getTaskConversationHistoryPage` 优先读取持久绑定。Codex 或 Claude 的位置缺失或失效时，先按已记录的原生 ID 核验新位置。无 ID 的旧主会话需要已登记的独立 Git worktree、同一任务创建代次、可信原生头和精确首提示词。共享目录、多个 Kanban 会话、继承或竞争转录会保留未决状态，直到取得独立归属证据。

Codex 先按精确 `cwd` 查原生 SQLite，再用会话日期范围限定后台目录读头。Claude 使用账户配置根及编码后的项目目录。同一来源时段的并发查询共用有界扫描。浏览器在扫描中自动重查，也可手动刷新。接口通过 `nativeHistoryLookup` 返回检索范围及状态，通过 `nativeHistorySource: "verified_read_only"` 标记读到的补证历史。来源切换时，旧游标要求刷新，界面继续显示此前加载的正文；两个只读来源的标记相同也保留已加载页。补证不会写入权威会话摘要、续跑身份或侧会话回报。完成扫描后若来源目录出现新转录，缓存立即失效。批量核验遇到较晚的损坏页时，`availability` 为 `partially_available`，`pagination` 也不再是 `end_reached`。显式清单里仍存在的任务，即使当前没有会话摘要，也会核验并按要求导出归档。

```sh
kanban task audit-native-history --project-path /path/to/registered/repository \
  --task-id "$FIRST_TASK_ID" --task-id "$SECOND_TASK_ID"
```

省略 `--task-id` 时检查项目中的 Codex 和 Claude 会话。报告按任务和会话排序，包含正文条数、分页进度、候选、拒绝原因与扫描成本。发现扫描范围未覆盖或原件不可读时，结论只适用于已检查的范围。批量命令默认有 10 分钟核验预算，各来源扫描及各会话分页也各有预算。用尽整批预算时，JSON 保留已完成且归属复核通过的范围，并通过 `auditTimeBudget` 标出仍待核验的任务。可按 `--task-id` 分批重验。显式设置 `KANBAN_CLI_HARD_TIMEOUT_MS` 时继续启用整条命令的硬超时，核验预算会留出归属复核和报告输出的时间。

M2 V1 归档另需提供从可信交接记录提取的来源清单。清单格式为 JSON 对象，包含 `schemaVersion: 1`、`sourceInstanceId` 与 `sessions`。每个会话条目使用原归档的 `sourceWorkspaceId`、`sourceTaskId`、`sourceTaskIncarnationCreatedAtEpochMs`、`sourceConversationSessionId`、`sourceAgentId`，另加来源记录中的 `archiveDigest`。将归档所在的 `history` 目录传给 `--archive-directory`，将清单和预期来源实例分别传给 `--archive-source-manifest`、`--archive-source-instance-id`。只有加上 `--include-archive-messages` 时，报告才输出校验全部分页摘要后的归档正文。报告保留归档完整度、缺口和重验条件。

## 共享时间线、二阶分组、按需增量传输与离线缓存

- **共享时间线与二阶分组**：`TaskConversationTranscriptDocumentReaderPanel`、`ReadOnlyTaskConversationHistoryPanel` 与 `AgentConversationChatPanel` 统一共用 `AgentConversationTimeline` 与共享纯函数 `src/agent-conversation/agent-conversation-timeline-grouping.ts`（在 `web-ui` 的 tsconfig / vite / vitest 三处同步别名）。连续次要项（`tool`、`reasoning`、非 `plan`/非 `error` 的 `system`/`status`）先按 `toolCallId`（及 Antigravity 同 `byteOffset` 保守按位回落）把 `tool_use` + `tool_result` 配对成单步，再把两条主消息之间的全部次要项打包为一级折叠过程组，点击组展示骨架清单（0 网络），点击组内单项做二级展开。实时 ACP 流式推理或执行中工具所在组自动展开，完成后自动收起。
- **主对话分页与默认骨架**：`runtime.getTaskConversationHistoryPage` 支持加性参数 `detailLevel: "skeleton"`、`primaryMessageLimit`（默认 `20`，**不设原始记录条数上限**，仅保留后端 16 MiB 磁盘扫描与 4 MiB 单响应体积安全阀）与 `afterSnapshotCursor`。骨架模式将超过 256 B 的次要正文剥离并写入 `meta.deferredBody` 精确字节定位器与 `meta.contentSummary`，≤256 B 短内容直接内联。
- **增量推进与 O(1) 按需取正文**：首次稳定快照响应返回 `snapshotHeadCursor`；刷新或二次打开凭 `afterSnapshotCursor` 核验前缀与分支连续性，无新增返回 `deltaMode: "unchanged"`，仅追加返回 `incremental_append`，前缀改写/截断/Rewind 或 Claude/OMP 分支切换在同一次往返内无缝回落 `reset_required`。展开折叠正文经 `runtime.getTaskConversationHistoryMessageBodies`（POST body，对端入口登记为 `read()` 档）按 `(segmentThreadId, byteOffset, subIndex)` 排序顺序 seek 批量读取；同一行多 `subIndex` 只解析一次，坏行返回项级错误不阻断同批其他项。
- **双层离线缓存与跨实例撤权铁律**：
  - L1 浏览器内存 LRU（`web-ui/src/runtime/task-conversation-history-client-cache.ts`，最多 24 会话 / ~32 MiB）保存消息、游标与展开/滚动位置，二次打开 0ms 渲染并后台增量 SWR 同步；对端进入 `owning_peer_kanban_instance_access_denied` 或取消配对时立即清空该对端全部内存条目。
  - L2 本地 runtime 磁盘持久化（`src/agent-session-history/task-conversation-history-cache-store.ts`，位于 `~/.cline/kanban/task-conversation-history-cache/`，权限 `0600`，200 MiB LRU）由本地历史接口与跨实例转发器写穿维护，仅经本机专用 `taskConversationHistoryCache.{read,listForWorkspace,clearSession}`（`localInstanceAdministrationProcedure`，永不对来访对端开放）读取；与旧看板缓存同步接入 `onPeerKanbanInstanceAccessTokenRejected`、转发器 `401` 路径、状态源与 `removePairedPeer`（含 `purgeGeneration` 防迟到回写）。
  - 远端实例离线时，[PeerKanbanInstanceLastReadBoardView](web-ui/src/components/peer-kanban-instance-last-read-board-view.tsx) 按卡标注离线会话缓存状态，支持直接打开只读离线文档（含 `?task=` URL 直达）；撤权场景严格不展示。
- **断点续传式增量完整下载**：点击「下载完整离线缓存」先拉齐剩余骨架页，再筛选本地仍带 `deferredBody` 的缺失条目按「≤ 80 条且预估 ≤ 1.5 MiB」分批调用 `getTaskConversationHistoryMessageBodies`，每批写穿 L1/L2，支持随时取消、断点续下与会话新增回合后只补新回合正文。
