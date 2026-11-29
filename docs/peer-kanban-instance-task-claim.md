# 跨实例认领：把任务连同执行权迁到另一台实例

来访实例 B 把已配对的所属实例 A 上的任务认领到本机：卡片、工作树（含未提交改动）与执行权迁到 B，接着在 B 上做。任务 `ad16b`，方案与用户决定见任务卡；跨实例访问的基础（配对、三档权限、对端入口、来访记录）见 `docs/peer-kanban-instance-access-and-unified-board.md`。

本文描述现行机制。当前完成到 M6（单卡核心、会话续接、附属存储与创始来源、复制之后与来源的对账、界面，只迁卡片、批量与整项目，以及收尾文档与部署后验证）；尚未落地的部分见文末「边界」。

## 角色与入口

- **只能单向调用。** 对端调用只有 B→A 一个方向，所以认领由 B 的 runtime 作业驱动，A 只被动应答。
- **A 侧对端接口 `taskPeerRelease.*`。** 作用域为 `peer_runtime_direct`：守卫照常按档位放行，但聚合方永不转发。B 上的浏览器与 CLI 打不到这些接口，只有 B 的 runtime 作业能经对端入口直接调用。

  | 接口 | 档位 | 说明 |
  | --- | --- | --- |
  | `preview` | read | 阻塞项、体量估算、会话续接预告、去掉凭据的 origin URL、A 认识的 have。同一项目的预检串行执行（估算会像 `git add` 一样写松散对象） |
  | `request` | operate＋开关 | 按 claimId 幂等；批量入参 |
  | `getStatus` | read | 只看得到本 grant 名下的记录；同时为租约续期 |
  | `readMaterialBlob` | operate | 按 sha 分块读取冻结材料，只给发起认领的 grant |
  | `commit` | operate | 带 B 的回读证据 |
  | `acknowledge` | operate | B 确认已激活，A 清理材料副本 |
  | `cancel` | operate | 仅在 commit 之前 |

- **A 本机接口：** `taskPeerRelease.cancelAsOwningUser`（所属用户在 commit 之前取消，不对来访实例开放；CLI 是 `kanban task release-cancel`）。
- **对账找回。** `getStatus`、`commit`、`acknowledge`、`cancel` 在本 grant 名下找不到记录时，按同一来访实例（签发 grant 时绑定的持久实例 ID）加 claimId 找回。对方重新配对拿到新 grant 后，旧 grant 名下已迁出、待确认的认领仍能对上。新的受理与材料读取不走找回。claimId 在 A 上全局唯一，跨 grant 或跨项目复用一律拒绝。
- **B 本机接口 `peerTaskClaim.*`：** `preview`、`start`、`getStatus`、`discard`、`copyAsIndependentTask`、`stopCopyReconciliation`、`getSourceRelationNeighborhoodSnapshot`。不在对端分类表里，来访实例调用一律被拒。
- **开关。** A 的实例设置 `releasesTasksToPeerInstances`，默认关，与档位相互独立；用 `kanban instance settings --releases-tasks true|false` 修改。开关只管新请求，并且在查过已有记录之后才判断：已受理的认领在开关关闭后重放，仍拿得到原结果。目录握手顺带下发这个开关（`owningInstanceAdvertisedAccess.releasesTasksToPeerInstances`）。
- **审计。** 认领的写接口都建在共同基座上：每次调用（含被拒的尝试）写进 A 的来访记录，批量入参的卡与 claimId 记在条目的 `taskIds`、`claimIds` 里。

## 执行围栏

一处判定（`src/core/task-peer-instance-ownership-transfer-execution-gate.ts`），全入口接线。围栏落在卡片字段 `taskPeerInstanceOwnershipTransfer` 上。不用持久 Stop，因为显式启动会清掉它。

被围栏的状态有三种：A 卡迁出中（requested、frozen）、A 卡已迁出（released，墓碑卡）、B 卡等待来源确认（awaiting_source_release）。B 卡激活（active）后与普通卡一样执行。

- **同步登记。** PTY 写入是同步的，读不了看板，所以每个 workspace 有一份内存登记（`src/state/workspace-task-execution-fence-registries.ts`），终端会话 manager 与 ACP 会话服务共用。runtime 加载 workspace 时从看板初始化。
  - 收紧时先改登记、再写卡；放宽时先写卡、再改登记。所以登记永远不比卡片宽松。
  - 唯一写点是 `src/state/task-peer-instance-ownership-transfer-card-writes.ts`。
- **进程启动闸。** `TerminalSessionManager` 的 `admitTaskProcessLaunch` 覆盖任务会话与 shell 的每一次启动，包括自动续跑、崩溃自动重启、待答问题的内存恢复。ACP 的 `startTaskSession` 同样有闸。托管会话的接回不经过启动闸。
- **PTY 写入漏斗。** session-manager 里所有直写 PTY 的地方都改走 `writeAdmittedTaskTerminalBytes`。写入分三类：
  - 终端协议应答：总放行；
  - 已受理操作的后续字节：放行；
  - 新输入：围栏中拒绝。

  人手敲进终端的字节在围栏中不进 PTY，每代进程只在终端里说明一次。策略测试断言：除漏斗本身外，session-manager 里没有其他地方直接写 PTY。ACP 的输入在登记任何提交之前拒绝。
- **入口层说明。** 以下入口调用同一个判定，提前给出易懂的拒绝原因：
  - `serializeSessionStartupAgainstTaskClosure`（在 closure 锁内判定；迁出设围栏也先取这把锁）；
  - 侧会话的 `assertTaskAllowsExecution`；
  - 聊天发送、原始终端输入；
  - Queue（阻塞原因 `task_execution_fenced_by_peer_instance_ownership_transfer`）；
  - 自动续跑资格；
  - 卡片动作：移 Stage、改字段、改名、贴纸、搁置、迁到其他项目；永久删除只放行已迁出的墓碑卡（工作树与 refs 随之清理）；
  - `ensureWorktree`、`discardGitChanges`、`deleteWorktree`（墓碑卡也不单独删工作树，I4）；
  - 程序化投递：每次投递尝试与 Codex 原生 `turn/start`、自动失败续接提交之前判定，围栏中结算为 `cancelled_before_delivery`。
- **自动移列与整板保存。** 被围栏的卡不自动移列。整板保存不能写入、改动或去掉这个字段，被围栏的卡整张冻结；快照里整列缺失时也按持久版本补回。
- **未覆盖的口子。** hook 生命周期事件不受围栏约束：迁出时要等会话回到等待输入，hook 必须照常改 facet。另外，经 tmux 或原生终端直连同一条 PTY 敲入的字节不经过漏斗，这一点由冻结时的进程退出证据和 commit 时的工作树重算兜底。

## 状态机

**A 迁出记录。** 文件是 `peer-kanban-instance-access/peer-task-releases/<workspaceId>.json`，键为 `peer:<grantId>:<claimId>`。

- 阶段：requested → frozen → released；或者 requested|frozen → aborted。
- 同一张卡跨所有 grant 只允许一条未结束的记录。
- 锁序：closure 锁 → 记录锁 → 看板锁。记录先落盘、再设围栏，中断时由启动恢复补上围栏。
- **冻结。**
  1. 停会话：`wait_until_ready` 等会话结束当前回合；`interrupt` 直接停。停会话用 `confirmProcessExit`；本 runtime 里有进程却没拿到退出证据时中止。之后按进程代次复核退出，pid 取自内存与持久化摘要两处（覆盖另一个共享数据根的 runtime、还没接回的托管会话）。
  2. 采集 Git 材料与卡片快照，写入 frozen。

**B 认领记录。** 文件是 `peer-kanban-instance-access/peer-task-claims/<claimId>.json`。

- 阶段：preparing → awaiting_source_freeze → material_fetched → materialized → commit_sent → active；或者 discarded、failed、copied_as_independent_task（复制之后对账确认来源已迁出时，再转为 active）。
- **第一次发送之前**先落盘 claimId 与预留的本机任务号。任务号优先沿用 A 的；全局任务身份登记簿里已被占用时另行分配。
- **托管者。** 作业由 runtime 进程实例托管，共享数据根的两个进程不会同时驱动同一条认领（复制之后的对账同样由托管者驱动）。托管者看起来还活着（含刚崩溃、心跳还在宽限期内）时，过一段时间再来接管。作业还在跑（例如正在退避睡眠）时又被要求启动，就等它退出后再跑一轮，不吞掉这次启动。runtime 关闭时叫醒所有在睡眠的作业，不等满一个退避周期。
- **发起去重。** 同一来源项目的发起在 B 上串行执行；同一来源任务已有未结束的认领时，返回那一条。
- **失败与降档。** 确定性的失败（本机物化、bundle 校验、材料不符、来源按请求报错）计入重试上限，超限且尚未 commit 时丢弃；连不上来源不计，按退避一直重试。被降到 read（403）时用只读的 `getStatus` 对账：commit 之前丢弃本机物化并停止心跳，让 A 的租约过期自动解除围栏；commit 之后保留物化，过一个租约周期再来对账。

**不变式：**

| # | 内容 |
| --- | --- |
| I1 | 任一时刻至多一张卡有执行资格：A 卡从 requested 起被围栏；B 卡在观察到 A 的 released 之前被围栏 |
| I2 | released 只在两个条件同时成立时写入：B 的回读证据与冻结清单一致，并且 A 在锁内重算工作树、确认冻结后没被改动。冻结之后来源被改动的，commit 时中止 |
| I3 | B 把找不到、不可达、结果未知都当作「待接续」，绝不当成中止 |
| I4 | A 的 released 记录在 B 确认之前永不裁剪；墓碑卡的工作树与 refs 在卡删除之前保留 |
| I5 | 目标端永远新建卡（新代次） |

**租约。** commit 之前的记录有一个 10 分钟租约，只存在 A 的内存里。B 每次调用都会续租，作业每 60 秒心跳一次。过期就自动中止并解除围栏；A 重启后租约从重启时刻重新计时。

**撤权。**
- **A 撤销 grant：** 该 grant 名下 commit 之前的迁出自动中止。runtime 没在跑时经 CLI 撤销的，在下次启动时补上。已迁出但对方还没确认的，撤销时给出警告。
- **B 在 commit 之前观察到 401：** 按「观察到撤权」把本机材料整个清掉，记录里从 A 读来的清单、标题、阻塞项也一并删掉；撤权之后才返回的材料读取按清理代次丢弃。作业期间任何地方（心跳、别的请求）观察到的撤权都算：进入 commit_sent 之前比对撤权代次，并当场向 A 确认一次授权。
- **B 在 commit 之后观察到 401，或 A 找不到这次认领：** 保持待接续，不删本机物化（A 的取消对找不到的记录返回 `not_found`，不是 `aborted`）；重新配对后经对账找回完成。来源永久不可用时只能「复制为独立新任务」，须本机用户授权。复制出来的卡带上 `copied_from_peer_instance_without_release_evidence` 标记，之后在后台与来源对账（见下节）。
- **激活时找不到本机卡：** 不宣布激活成功，材料保留在本机，也不让 A 清理副本，记明需要人工处理。

**复制之后与来源的对账。** 复制只在 B 已物化（A 已冻结：A 卡被围栏、会话已停，B 有完整材料与回读证据）之后才允许。复制之后 B 卡照常执行，认领作业在后台继续查 A，重连时按 A 的状态收口，不让两边无声地各走各的。对账进度在认领记录的 `copyReconciliation`（`watching`／`upgraded_to_claim`／`diverged`／`stopped`），复制卡上的 `sourceReconciliation` 给界面显示。

| A 的状态 | B 的处理 |
| --- | --- |
| 仍冻结 | 持有 B 卡的 closure 锁（挡住结案、再次迁出与删除；锁只覆盖这一次请求与转认领的写卡），锁内再确认卡仍是这次复制，然后用原来的回读证据补发 commit（与认领作业同一个 `sendCommitToSource`）。A 照常在锁内核对自己的工作树与附属存储冻结之后没变。A 回 released 后 B 卡转为 `claimed_from_peer_instance`／active（保留 `mainSessionContinuation`），记录改为 active、`outcome` 为 `reconciled_after_copy`，再向 A 确认。会话与附属存储复制时已导入，B 卡的工作树与会话不动 |
| 已 released（commit 在复制之前就生效了，只是应答丢了） | 同样转为正常认领 |
| 已 aborted（所属用户取消、租约过期、撤销 grant、冻结之后改过），或补发的 commit 被拒 | 标记分叉（`diverged`，卡上带 A 的中止原因码）。commit 被拒时先请 A 取消、解除围栏 |
| 找不到这次认领 | 连续 3 次才停止对账（`stopped`）；一次找不到可能只是 A 刚重启或 grant 换过。按 I3 也不当成中止 |
| 拒绝访问（401）、配对已删除、不再允许读取状态（读也 403） | 停止对账 |
| 降到只读（补发 commit 403） | 这一段不再续租，过一个租约周期再查（届时 A 多半已因租约过期中止，转为分叉） |
| 不可达 | 一直等，按退避查：1 分钟起、最长 5 分钟。A 的租约是 10 分钟、A 重启后从重启时刻重新计时，最长间隔必须明显短于它：A 一恢复，B 在租约到期前就能查到它，查询本身也为它续租 |

- **B 卡变了。** 在 Done 列（`trash` 列就是已结案）照样补发 commit、转为认领：在 B 上做完的任务正该让 A 卡变成已迁出，不能让 A 上的旧卡重新可执行。从看板上删除：请 A 取消迁出、解除围栏（多半是不要这份副本、回 A 上继续），停止对账；A 恰好已迁出的，记录记为转认领、注明需要人工处理。被再次迁走或被别的认领改动：停止对账、不动卡，A 的租约到期后自动解除围栏。上次已把卡写成认领、记录还没收口就退出的，恢复时只把记录收口。
- **向 A 确认只在 B 确实有这张已激活的认领卡时才发**（`acknowledgeSource` 统一判定，激活、对账与启动恢复都经过它）：确认之后 A 会清理材料副本，B 找不到卡时那份副本是恢复的唯一依据。
- **补发 commit 连续 5 次被 A 报错**（按请求报错，不是不可达）：停止对账、不再续租，A 的冻结随租约到期解除。
- 每一轮只查一次，下一轮另排定时器（不在作业循环里长时间睡眠）。同一条认领只留一个定时器，更早的取代更晚的：例如 commit 被降档后排了 11 分钟的恢复，之后用户复制，第一轮对账仍按复制后的间隔进行。退避与 commit 失败次数只在内存，runtime 重启后从头计。复制决定已落盘、复制没做完就重启的，恢复后先把复制做完，再开始对账。
- A 一直不可达时对账一直等。本机用户可以随时停止（界面上来源详情里的「停止对账」、CLI `claim-stop-reconciliation`）：停止之后两边的卡各自可执行，所以须附授权原话（界面上的确认按钮文案即原话），发起者与授权记在 `copyReconciliation.stopRequest`。停止时不再查 A，并请 A 解除围栏；A 不可达时如实记为「来源上的结果未知」（A 若仍冻结，租约到期后自动解除围栏；若已确认迁出，A 上的卡是只读的已迁出卡）。A 其实已经迁出的照样转为认领，返回 `upgradedToClaim`（不算失败）。删除与 A 的配对也会让它停下。
- 用户在 A 可达时也选了复制的（复制入口本是给「来源永久不可用」的），第一轮对账就会把它转为正常认领：这正是用户本来要的认领，而且只在 A 证明冻结之后没被改过时才发生。

## 材料

- **Git**（`src/workspace/git-working-state-transfer.ts`）
  - **A 冻结时：** 生成三个提交：H 是 HEAD；I 是 index 树的提交；W 是工作树提交，以 index 树为种子，所以「已暂存但被忽略」的文件也保留。三者写进 `refs/kanban/task-peer-releases/<claimId>/<taskId>/…`，用 bundle 交付，B 报来的 have 会被省掉。
  - **B 回放：** 先 `bundle verify`，再带 `transfer.fsckObjects` 拉进 `refs/kanban/task-peer-claims/…`。物化是 `ensureTaskWorktreeIfDoesntExist` 的第三个来源分支，只在 awaiting_source_release 阶段生效：`worktree add --detach H`，再把工作树设成 W、index 设成 I。B 不需要认得 A 的 baseRef（A 常从本机没有的本地分支起步）。
  - **回读：** 两侧用同一个函数判定：HEAD、index 树、以 W 为临时 index 时的 `diff-files` 与未跟踪文件。
  - **预检阻塞项：** unmerged、进行中的 merge／rebase、gitlink、filter 属性、intent-to-add、skip-worktree、sparse、shallow、体量超限（按 B 已有的提交算增量）。卡片级还有：没有工作树、后台命令还在执行、排队投递未结清、待答问题、交接或结案进行中。stash、upstream、被忽略的文件只提示、不迁移。
  - **分支：** A 的 HEAD 在命名分支上、B 没有同名分支时才在 B 建分支；分支名按不可信输入处理（`check-ref-format`、`--end-of-options`），新建的分支记进认领记录，丢弃时删掉。
  - **清理：** 丢弃时只删确认属于本次认领的工作树（本机卡就是那张，或工作树 HEAD 就是来源 HEAD）；删除失败则重试，不写成已丢弃。
- **卡片。** 按白名单字段迁移。路径、会话绑定、结案与交接记录、外部工作流、种子会话等本机专属字段都不带。权限档位只收紧、不放宽：比 B 的默认档（由 `agentAutonomousModeEnabled` 推出）宽时收紧到默认档，除非 B 端用户明确授权保留。
- **会话**（`src/peer-kanban-instance-access/peer-task-native-conversation/`）。设备之间用户名、HOME 与工作树路径一般不同，所以按「路径不同」设计。
  - **探针结论（2026-11-28，Claude Code 2.1.332、codex-cli 0.172.0）。** Claude 的转录原样放进 B 工作树对应的 `<CLAUDE_CONFIG_DIR 或 ~/.claude>/projects/<编码后的 B cwd>/`，在 B 的工作树里 `--resume <id>` 能续接；Codex 的会话族在 B 的 home 里时，`-C <B 工作树> resume <id>`（exec 与 TUI 都测了）能续接，不弹目录确认框；真实二进制上「导出 → 导入 → 换目录续接」也实测通过。两家都不改写转录、不 fork。
  - **转录里的来源目录。** 转录头与迁移前的回合记的是 A 的工作目录。导入的摘要在 `agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances` 里列出这些目录；Kanban 自己的 Codex 转录读取器（输入接受对账、回合完成证据、当前回合工具活动、分页历史）比对 cwd 时把它们也算作本会话的。
  - **A 冻结时逐会话导出原生对话**，写成「可移植文件集」材料（`portable-file-set-archive.ts`：相对路径、字节数与 sha256 加原始字节；B 侧逐条校验路径、只写普通文件、核对哈希，目标已有不同内容的同名文件就拒绝）。Claude 带 `<id>.jsonl` 和同名目录（子 agent、工具结果；同名目录是软链时不跟进）。Codex 先把停写的会话族复制进一个干净的暂存 home（rollout、分页读取依赖、各库里属于本族的行，复用同机迁移的原语），用原生 `thread/read` 核对暂存 home 与来源一致，再打包。原生材料与 Git 共用每任务的体量上限，超出的会话 fallback 成全新会话。某个会话导不出来只记一条带会话 ID 的提示，不拦迁出。Claude 会话被搬进 Claude 后台守护进程（`/background`）时报阻塞项 `claude_session_moved_into_background`。
  - **B 在激活时导入**，也就是 A 确认 `released` 之后：撤权丢弃（只发生在 commit 之前）时本机原生存储里还没有任何来自来源的对话，只需删认领材料目录。归档的会话标签、原生 ID 与清单、来源摘要交叉核对。主会话先导（侧会话多从主会话分叉）。Claude 落到 B 工作树对应的编码目录；Codex 导入看板受管的 Codex 目录（不写用户原生的 `~/.codex`），导入前严格比对结构（每个库、每张表、索引与触发器的 SQL、`_sqlx_migrations` 都要一致，不拿来源的结构在本机建任何东西；唯一的例外是 Codex 懒建的 `thread_history_1`：本机还没有它、而两端 `state_5` 迁移记录一致时，按来源结构建这一个库），用归属标记（认领的 claimId）保证要么完整导入、要么不留痕，中断后同一认领可以重放；导入后用原生 `thread/read` 核对。
  - **会话摘要改写成本机形态**，在 workspace state 写锁内与主会话绑定一起写入，再装进会话管理器（已打开的终端面板保留订阅）。主会话 ID 随卡换成本机 ID；侧会话 ID 原样沿用，撞上本机别的卡的会话（例如 A→B→A 时 A 的已迁出卡还保留着同一批侧会话）时换成由 claimId 推出的确定新 ID。creator、回报目标、上下文来源、父会话等引用按映射改写（回报目标没迁过来时改指主会话），进展与阶段目标的所属会话一并改写；facet 写完整的 idle 三元组，进程期字段清空；侧会话启动设置里的权限档位与卡片同规则收紧。续接交给现有链路：用户打开任务时前端自动续跑，adapter 按原生 ID 寻址。来源交接过主会话时，只在当前主会话原生续接时把卡绑定到它。
  - **fallback 成全新会话。** 其他 agent（Kimi、Cursor、OMP、Droid、Kiro），以及导出、导入或核对失败的会话：主会话不导入摘要（否则重载时会从卡片回填 agentId、被当成可续跑的旧会话），下次启动是全新会话；侧会话只保留元数据与进展（不能恢复）。原因逐条进认领记录的 `sessionImport.notices`。预检列出两端的 Codex 版本，不同时提示 Codex 会话多半会 fallback。
  - **fallback 时交给新会话的材料**（`sessionImport.freshMainSessionHandover`）：来源会话的阶段目标、最近 5 条进展、没迁过来的内容，以及来源主会话的计划正文与最后一条 agent 回复。后两样由 A 冻结时用主会话交接现成的材料组装器取出（`peer-task-main-session-fallback-handover-material.ts`，组装器由 runtime 注入，不启动 agent；组装与读计划文件一起受 10 秒时限）。计划正文每一档都取最新的一份：已批准的计划文件（按修改时间），其次是转录里内嵌的最后一份计划，最后是未确认的计划文件——只认 Claude 计划目录或来源工作树里、不是任务需求引用的那几份，只读普通文件、不跟软链，转录里顺带提到的别处文件不读，免得把无关内容带到另一台机器。计划文件超大时只读开头与结尾各 128 KiB；交给新会话时超长保留开头与结尾（计划截到 16000 字、回复截到 8000 字）；最后一条回复已带着这份计划时只交回复。装进 `side_store_snapshot`，标签 `main_session_fallback_handover_material`（旧版认领方忽略）。只认属于来源主会话的那份；取不到只记提示，不拦迁出。原生续接时用不到，转录里本来就有。
  - **启动时的说明**（`src/prompts/peer-instance-claimed-task-append-system-prompt.ts`）。只在两种启动时追加到系统提示：续接迁来的原生对话时，点明历史里来源机器上的路径已失效；主会话 fallback 后第一次全新启动时，让它在已有改动上继续、给出交接要点（计划正文与最后一条回复放在 `<source-session-plan>`、`<source-session-last-agent-message>` 里，标明取自来源、可能已过时）。其余启动不加。说明不占回合，不要求 agent 核对或汇报。
- **附属存储**（`src/peer-kanban-instance-access/peer-task-side-stores/`）。A 冻结时每个存储各导出一份可移植文件集材料（blob 种类 `side_store_snapshot`，标签是存储名），与 Git、原生会话共用体量上限；B 在会话导入之后（要用会话 ID 映射，映射存在 `sessionImport.targetSessionIdBySourceSessionId`）、激活之前按下面的顺序经各自唯一写点导入，逐个存储在 `sideStoreImport` 里打完成标记，重启后从没做完的继续。每个存储的导入各自幂等，瞬时失败（文件锁超时之类）重试几次；仍导不出来或导不进去只进提示（`side_store_not_transferred`／`side_store_not_imported`，带 `sideStoreName`），不拦认领。只迁定义与内容，不迁来源机器上的过程状态。
  - **停写证据同样覆盖附属存储。** 执行围栏只拦 agent，界面与 CLI 仍能在冻结之后改这张卡的 prompt、finding、验证定义与可视化。A 在 commit 时逐个重导出、与冻结时的材料比对哈希（冻结时就没导出成功的不比），变了就按 `source_changed_after_freeze` 中止，提示重新认领，不让 B 拿走过时的版本。
  - **没有原生续接的会话**（主会话 fallback、侧会话只剩元数据）：本机历史里没有来源的轮次与消息，findings 的轮次锚降为会话级，草稿的「已用」证据不带（只留「已用」标记）。交接过的主会话没能导入时，来源主会话名下的附属内容归到本机卡 ID 上的全新主会话。
  - **部署后验证定义**：定义连同资产目录（脚本、fixture，保留可执行位）迁到本机卡上，资产目录改成本机的规范目录（来源自定义的绝对路径不带，否则清理会删到本机同名路径），过与 `verification register` 同一道护栏（`src/deployment/authored-verification-definition-registration-guards.ts`）；带脚本、入口文件却没随资产过来的不注册。验证结论（`verifiedAt`、结案原因、待确认）属于来源的部署组，永不导入。`verificationId` 一律由 claimId 与来源 id 推出（并发的两次认领不会争同一个 id）；本机这张卡上已有这个 id 视为重放，不重新注册（重新注册会换注册号并取消正在执行的验证）。
  - **commit provenance**：提交对象随 Git 材料到了本机、SHA 不变，所以来源记下的各世代（创建锚点即来源的 base 边界、观测到的任务提交、已提交改动量的留存历史）原样换到本机卡上，替换物化时记的占位世代；来源的工作树快照（绝对路径、reflog 令牌）不带，本机下次探测自己重算。
  - **任务可视化**：全部已发布修订（修订历史与版本号）迁过来，归属（workspace、任务、会话、仓库路径）改成本机的；入口 HTML 带任务署名时按本机卡重写署名，`revisionId` 随内容重算；当前版本号与发布时间以来源登记表为准（同样内容再发布时修订目录沿用第一次的）。待处理的预览请求不带。本机的发布序号按导出时登记表里的最大序号抬高（重放也抬），免得本机的新发布被判成更旧的版本。可视化 ID 由发布时的 key（没给 key 时是来源机器上源 HTML 的绝对路径）推出，所以没给 key 的可视化在本机重新发布时会成为一个新的可视化。
  - **任务作用域的 prompts**：按会话 ID 分桶（不是卡 ID），只迁这张卡名下各会话的桶，字段原样保留；草稿的「已用」证据改写到本机的 workspace 与会话。导入走 prompt library 的新 mutation `import_task_scoped_prompts_from_peer_instance_claim`：同一个桶里已有同 id 视为重放，同 id 在别的桶里时换成由桶与 id 推出的确定新 id。
  - **Exploratory findings**：条目本身没有卡 ID，只迁 provenance 链接指向这张卡会话的条目，链接只留指向这张卡会话的；`turnCheckpointCommit` 置空（来源的 turn checkpoint 不随 Git 材料过来）。写入走 `exploratory-api.ts` 的第七个写点 `importFindingsFromPeerInstanceClaim`（runtime 内部调用，不对外开 procedure），条目带 `importedFromPeerInstanceClaim` 以便重放跳过；同 id 被本机另一条占着时换成确定 id，取代关系随之改写；导入后必须在容量裁剪中全部存活，否则整体放弃并记提示。
  - **来源上的关系**：A 冻结时把来源卡的一度关系邻域作为只读快照带上（`side_store_snapshot`，标签 `source_relation_neighborhood_snapshot`：认不得这个标签的旧版认领方直接忽略）。B 激活时另存一个文件（`peer-task-claim-source-relation-neighborhoods/<claimId>.json`，`readPeerTaskClaimSourceRelationNeighborhoodSnapshot`），记录里只记 `sourceRelationNeighborhoodSnapshotState`。引用都在来源实例的命名空间里，本机不据此建关系。界面显示「来源实例上的关系」随 M4 接线。
- **创始来源与迁移来历是两维**（契约由任务 `10d58` 定义，见 `docs/task-creation-origin-metadata.md`）。
  - B 上的建卡事件意图是 `PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND`，由系统组件写入、不带 `onBehalfOfInitiatingWorkUnit`，投影不为它投影 created_by，所以不会把发起认领的人记成创建者。
  - 材料下载完后，认领作业直连 A 读 `workUnit.getTaskCreationOrigin`，按本机 schema 校验后用 `buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead` 换算到本机命名空间（只换算这一次），存进认领记录的 `sourceTaskCreationOrigin`。读取期间观察到撤权的应答丢弃；commit 之前撤权丢弃认领时这个字段与其他读来的内容一起清掉。读取失败（网络、超时、来源账本暂不可读）记为可重试，激活与启动恢复时再读，至多 5 次；来源给出本机不认识的格式时不重读。
  - 激活（以及复制为独立新任务）之后在后台写 `task_creation_origin_imported_from_source_kanban_instance_card`：主语是本机卡，行动者是发起人（发起认领时解析好的账本行动者存在 `claimInitiatorLedgerActorEnvelope`；界面发起时带 `boardMutationInitiatorOfClaimedTaskCards` 标注才算用户手势），幂等键 `<claimId>:creation-origin-import`。写进账本后在记录上记 `creationOriginImportEventRecordedAtEpochMs`，没记上的由 runtime 启动恢复再写一次。读不到来源的创始来源时不写，卡上显示「未记录」。投影规则没有改，投影版本不变。
- **复制为独立新任务**同样导入会话与附属存储（来源永久不可用时这是唯一的出路），也写创始来源导入事件；启动时的说明对复制出来的卡同样生效。复制决定（`copyAsIndependentTaskRequest`）先落盘、再导入内容：中途重启后作业见到它就把复制做完，认领作业本身不再继续。之后与来源的对账见「状态机」一节。

## 只迁卡片、批量与整项目

- **只迁卡片。** 卡不是 inplace、确定没有工作树（路径查询报 ENOENT；权限或 I/O 错误时按「不确定」处理，不当作没有）、也没有任何会话（例如从未启动的 Backlog 卡）时，可以只迁卡片与附属内容，到本机启动时再按 baseRef 建工作树。有会话却没有工作树的卡、派生任务（首次启动要等来源任务合入）与带预置会话种子的卡仍是阻塞项：这些条件绑在来源本机的记录上，只迁卡片会丢掉。B 在预检与发起时确认本机仓库能解析这张卡的 baseRef（`card_only_base_ref_missing_on_claiming_instance`），解析不了就不认领。版本兼容：请求与 commit 的 schema 是 strict 的，A 在预检里声明 `cardOnlyTransferSupported`，每张卡带 `transferMode`；B 只在 A 声明支持时才在请求条目里带 `transferMode: "card_only"`，不带时 A 照旧报 `task_worktree_missing`。A 冻结时不采集 Git，清单的 `git` 为 null；commit 时的停写证据是「卡还在、工作树仍不存在」，冻结之后被启动过就中止。B 物化只建被围栏的卡，回读证据的 Git 三项为 null，激活时会话为空。
- **一次往返受理。** 一次发起多张卡（同一来源项目），而且 A 在预检里声明 `batchedReleaseSupported` 时编成一批（`batchId`）：B 先把全部认领记录落盘，再用一次 `request` 发全部条目，应答逐条写回；失败时记录留在 preparing，各作业逐条重试（按 claimId 幂等）。
- **共享 bundle。** A 先把一次请求里的条目全部写进日志，再启动这一批的冻结作业（冻结早于后面条目的受理，屏障会提前闭合）。冻结时先各自停会话、采集 H／I／W，再在内存里的批屏障等兄弟：仍在 requested 的兄弟全部采集完、或等满 60 秒后，用已采集兄弟的全部 refs 打一个 bundle（共享历史只出现一次），硬链接（失败则复制）进每张卡的材料目录，各卡清单引用同一个 sha 与各自的 refs；之后才采集完的卡、以及共享 bundle 打不成的卡都改为单独打包，不让整批中止。共享 bundle 先写在独立的批工作目录（`peer-task-release-batch-scratch/`，不与按 claimId 的材料目录同根：批 ID 由认领方给出），收进各卡之后只删这一个文件，runtime 启动时清掉上次留下的。屏障期间这张卡的 closure 锁保持占用，同卡上的取消迁出最多等一个屏障时限。A 重启后屏障随冻结作业重建（采集按固定时间戳，提交不变）。B 下载时按 sha 去重：同批兄弟正在下或已下完同一份，就等它、然后本机链接过来（「有没有人在下、没有就登记」在同一段同步代码里完成）；下载与物化同时进行的不超过 4 条；各卡照常只 fetch 自己的三个 ref（共享 bundle 里兄弟的 ref 只允许是迁出命名空间下 head／index／worktree 形状）。
- **合并查询。** 同一来源实例、同一来源项目、作业正在本进程里跑的认领共用一次 `getStatus`（最多 200 条，查询本身为它们全部续租；作业被刻意停下等租约到期的不带），结果在一个轮询间隔内复用；commit 之前的最后确认不用缓存。结果带撤权代次：观察到撤权就清掉，撤权前发出、之后才返回的查询不写回。批量受理的应答只认这次发出去的 claimId；预检与受理的请求时限按卡数放宽（每张 1.5 秒，最多 5 分钟）。
- **整项目。** `peerTaskClaim.listClaimableSourceTasks` 读来源项目的看板（read 档），按列与状态初筛出可认领的卡（Backlog、In Progress、Review、Validation；Done、搁置、迁移中与已迁出的不算），能不能迁出仍由预检判。CLI `--all-claimable`（超过 200 张时只发起前 200 张、`ok` 为 false 并提示再跑一次；不能与保留权限档位同用）；界面上远端项目行的「认领整个项目到本机…」：一次预检，列出被挡下的卡与原因，只发起其余的（带各自的卡代次），受理后按卡列出进度。批量时权限档位一律按本机默认档收紧，需要保留更宽档位时逐张认领。
- **效率。** 服务层夹具里 5 张共享一段 400 KB 本机没有的历史的卡：批量只发 1 次 `request`、共用一个 bundle 且只下载一次，从来源读的材料字节不到逐张认领的 40%，总请求数不到 80%（`peer-task-claim-service.test.ts`「批量认领」）。

## 界面

- **认领入口。** 统一看板里另一台实例的项目，卡片工具栏上有「认领到本机」（`web-ui/src/components/peer-task-claim/`）。按本机最近读到的所属实例状态说明不可用的原因（读不到、协议不一致、只读档、对方没开放认领、卡本身正在迁移），未知时放行，由所属实例判定。
- **认领对话框。** 预检（阻塞项、每个会话的续接方式、预计体量与最大的几项、不会随迁移带走的内容如 stash 与被忽略的文件、两端 Codex 版本）→ 选本机已登记的目标项目（只在唯一一个 origin 相同的候选时预选一次；按仓库匹配不到的本机项目也列出来，标明须确认是同一个仓库；没有候选时提示先在本机添加项目，不在对话框里隐式登记或克隆）、忙碌策略、来源卡权限档位比本机默认宽时的「保留」勾选（勾选即本机用户授权；保留的上限是来源卡自己的档位，侧会话里更宽的设置照样收紧）→ 发起，带 `boardMutationInitiatorOfClaimedTaskCards: "web_ui_user_gesture"` 与预检时看到的卡代次（`expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId`：来源上的卡在两次请求之间换代就不认领）。换目标项目时上一份预检作废，新结果回来之前不能发起。受理后对话框收尾为绑定这条认领的进度视图（轮询 `getStatus`），不留可再次提交的表单；同一张卡已有进行中的认领时直接打开那一条。进度视图里 commit 之前可放弃，materialized／commit_sent 可「复制为本机的独立任务」（明确确认，说明后台对账与两种结局；确认按钮文案即授权原话）。
- **对话框由页面级宿主持有**（`peer-task-claim-dialog-host.tsx`，挂在 App 根）：卡会随迁移进度换角色、被移进默认折叠的「已迁出」组而卸载，对话框挂在卡上就会在用户盯着进度时消失。卡体只登记要打开哪一个。
- **卡上的状态**（放在卡体 `task-card-body.tsx` 里、自带动作，主看板、Focus View 与它的孪生卡头、置顶板、跨项目切换器都渲染同一个卡体，所以每个宿主一致）：
  - A：迁出进行中显示「正在迁到 X（停会话中／等确认）」，本机项目里给「取消迁出」（确认后调 `taskPeerRelease.cancelAsOwningUser`）；已迁出显示「已迁到 X」，点击打开迁移后的卡（X 就是本机时用本机项目的裸 ID，否则要求本机与 X 配对）。
  - B：等待来源确认时显示「等 X 确认迁出」，点开看进度；认领来的卡与复制出来的卡带「来自 X／复制自 X」徽标（hover 显示来源任务、迁入时间与主会话续接方式），点开是来源详情：来源实例上的关系（冻结时的快照）、复制卡的对账状态与「停止对账」、「打开来源上的卡」。复制卡另显示对账状态（正在对账／与来源分叉／已停止）。
  - 认领记录与关系快照存在认领方本机。在别的实例的统一看板里看这些卡时（卡所在项目是限定 ID），进度、关系与停止对账都不可用，只显示状态并说明在那台设备上查看；唯一例外是那张卡正在迁到本机（远端来源卡上的提示与工具栏按钮都能打开本机这条认领的进度，对话框关掉之后从这里找回）。判断「是不是本机」用本机的持久实例 ID（`peerInstanceAccess.getLocalInstanceOverview`，只读一次、缓存）。
- **「已迁出」分组。** 已迁出的墓碑卡单独成组（优先于搁置），只在确有这样的卡时出现，主看板与 Focus View 都默认折叠：默认只看迁移后的卡，展开这一组才看到来源上的已迁出卡。不能拖进拖出，不在跨项目切换器里出现；离线只读视图里也不按原 Stage 显示，只计数。迁移进行中与已迁出的卡不给启动、移列、编辑、改名、置顶与搁置，迁移进行中的卡不能删、不能拖。跨项目切换器的精简行不显示迁移状态，展开卡才显示。

## CLI

```bash
kanban instance settings --releases-tasks true            # 在 A 上开启
kanban task claim --from-instance <A> --from-project <A 上的 workspaceId> (--task-id <id>… | --all-claimable) \
  [--target-project-path <B 上已登记的项目>] [--busy-strategy wait_until_ready|interrupt] [--wait-seconds N] \
  [--keep-source-agent-permission-mode --authorization-user-quote … --authorization-source-reference …]
kanban task claim-status [--claim-id <id>]
kanban task claim-discard --claim-id <id>
kanban task claim-copy-as-independent --claim-id <id> --authorization-user-quote … --authorization-source-reference …
kanban task claim-stop-reconciliation --claim-id <id> --authorization-user-quote … --authorization-source-reference …   # 停止复制之后与来源的对账
kanban task release-cancel --claim-id <id> [--project-path <A 上的项目>]   # 在 A 上取消进行中的迁出
```

- 来源用 `--from-instance`／`--from-project`，不用任务命令的全局 `--instance`：全局 `--instance` 的意思是「把命令转给那台实例执行」，含义相反。
- 不需要幂等键：B 按来源任务身份去重，原样重跑同一条命令拿到的就是那条进行中的认领。代次在预检时自动绑定。
- 目标项目必须已经在本机登记；没有登记时给出显式登记或克隆的提示，不隐式登记。省略 `--target-project-path` 时只在唯一一个按 origin URL 匹配到的候选时自动选；只按目录名匹配到的可能是无关仓库，必须显式指定。
- `--from-project` 也接受统一看板上的限定形式 `<实例>~<workspaceId>`。`ok` 只在没有被拒、也没有以失败或丢弃结束的认领时为 true。

## 部署后验证

任务 ad16b 注册了 5 条（`kanban verification list --task-id ad16b`）：1 条自动脚本（部署后的运行实例启动了认领服务、CLI 带上 M3.5–M5 的命令与选项）与 4 条引导人工（真实双机的 Claude 原生续接与工作树一致、Codex 原生续接、整项目批量共用一个 bundle、复制后 A 重新上线时的自动对账）。都是测试证明不了、自然使用也不会马上暴露的；界面点几下就能看出来的不单独注册。

## 边界（尚未落地）

- **会话的已知缺口。**
  - 认领来的任务启动时追加的说明（含 fallback 交接）只接在 PTY 启动链路上；OMP 走 ACP 通道（`acp_stdio_subprocess`，非默认）时收不到。随 OMP 适配一起做。
  - Cursor、Kimi、OMP 的跨机原生续接没有做（本机没有这三个 CLI，无法实测），按 fallback 处理；留到另一台设备上适配。
  - Codex 的 A→B→A：A 的受管 Codex 目录里还留着迁出前的旧副本，导回 A 时按「本机已有这段对话的另一份副本」拒绝，该会话 fallback 成全新会话。要接上，需要在确认旧副本是新内容的前缀后安全替换，留作后续。
  - 带 Codex 原生排队消息（`queue_1`）的会话：本机库的插入触发器会自动写修订号，与复制来的行冲突，导入失败（会被干净撤回）后 fallback。同机迁移的复制原语有同样的问题。
  - 侧会话已结清的 operation 记录不随迁。
  - Claude 转录里有 `session-owner`（账号与组织 UUID），B 登录的是另一个账号时 `--resume` 的行为未测；Codex 端到端只在本机实测过。两者留给部署后验证。
- **附属存储的已知缺口。** 两端都在同一批迁移里的关系没有在本机重建（每张卡只带来源上的关系快照）；同批卡之间的关系要等本机账本支持跨卡导入关系后再做。命令执行历史、RVF 记录、结案历史、交接产物、通知等不迁移，留在来源上可读。
- **界面的已知缺口。** 目标项目没登记时对话框只提示去添加项目，不在对话框里登记或克隆（方案原有「目标项目的选择／登记／克隆」，待用户决定是否补）。「已迁出」是默认折叠、有卡才出现的分组，不是方案原写的工具栏筛选按钮（看板没有工具栏筛选体系）。
- **分叉之后。** 复制卡与来源卡分叉（`diverged`）之后的差异比对与合并（工作树、会话）没有做，界面只提示。
- **批量的已知缺口。** commit 与 acknowledge 仍是逐卡各一次（方案原有「一次提交」，待用户决定是否补）；turn checkpoint 的 refs 不随材料迁移，B 上不能 rewind 到迁移之前的轮次；批屏障只在内存里，A 重启后同批里已冻结的卡不再参与共享（各自已有 bundle）；整项目一次最多 200 张。
- **Git 的已知缺口。** bundle 抓取时 fsck 是否生效还没有测试；两端的换行或编码配置（`core.autocrlf`、`eol`／`text`／`working-tree-encoding` 属性）不同时，树一致不保证磁盘字节一致。
