# 跨实例认领：把任务连同执行权迁到另一台实例

来访实例 B 把已配对的所属实例 A 上的任务认领到本机：卡片、工作树（含未提交改动）与执行权迁到 B，接着在 B 上做。任务 `ad16b`，方案与用户决定见任务卡；跨实例访问的基础（配对、三档权限、对端入口、来访记录）见 `docs/peer-kanban-instance-access-and-unified-board.md`。

本文描述现行机制。当前完成到 M9（单卡核心、会话续接、附属存储与创始来源、复制之后与来源的对账、界面，只迁卡片、批量与整项目，收尾文档与部署后验证；M7：在本机常用目录里找目标仓库并随认领登记或克隆，turn checkpoint 与 Claude 文件备份随材料迁移；M8：跨项目切换器 Recent 的「已迁出」筛选，A 侧冻结与停写核验按 stat 走；M9：跨实例关系接续）；尚未落地的部分见文末「边界」。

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
  - **A 冻结时：** 生成三个提交：H 是 HEAD；I 是 index 树的提交；W 是工作树提交，以 index 为种子，所以「已暂存但被忽略」的文件也保留。三者写进 `refs/kanban/task-peer-releases/<claimId>/<taskId>/…`，用 bundle 交付，B 报来的 have 会被省掉。
  - **按 stat 判断改动，不通读工作树。** W 的种子是真实 index 的副本（与 I 出自同一次复制），带着 stat 信息，`add -A` 只重新哈希 stat 变了的文件；算出 W 的临时 index 留在这次迁出的材料目录（`frozen-worktree-index`，只在 A 本机用，不进清单），commit 时 A 在它的副本上 `update-index --refresh`、`diff-files`、`ls-files --others` 做停写核验，与 `git status` 同一机制。复制 index 时带上原件的 mtime（git 判断 racy-clean 以 index 文件自身的 mtime 为基准，副本若带「现在」的 mtime，同一时刻被改过的文件会被当成干净）；临时 index 关掉 fsmonitor 与 untracked cache，并强制比较 ctime 与完整 stat，改完内容再把 mtime 拨回去也查得出。冻结 index 读不到、树不是 W、或带了 `add -A` 会跳过的条目时，退回以 W 为种子的全量哈希。冻结 index 旁边另记一份「影响内容换算的设置」指纹（`info/attributes`、全局 attributes 文件、`core.autocrlf`／`eol`／`checkRoundtripEncoding`、`filter.*`）：冻结后只改了这些设置时，文件 stat 不变，按 stat 会判一致，而按新设置哈希出的 blob 已经不同；指纹对不上就退回全量哈希，两条路径的结论保持一致（工作区里的 `.gitattributes` 本身是文件，改了 stat 就变）。B 的回读照旧全量哈希（它刚写下这些文件，回读本就是要读一遍）。实测本仓库（3178 个文件、35 MiB）一次核验从 0.17 秒降到 0.03 秒；省下的量随工作树体量线性增长，批量时 commit 在 A 的每项目 journal 锁内串行，省下的时间逐卡累加。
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
  - **会话摘要改写成本机形态**，在 workspace state 写锁内与主会话绑定一起写入，再装进会话管理器（已打开的终端面板保留订阅）。主会话 ID 随卡换成本机 ID；侧会话 ID 原样沿用，撞上本机别的卡的会话（例如 A→B→A 时 A 的已迁出卡还保留着同一批侧会话）时换成由 claimId 推出的确定新 ID。creator、回报目标、上下文来源、父会话等引用按映射改写（回报目标没迁过来时改指主会话），进展与阶段目标的所属会话一并改写；facet 写完整的 idle 三元组，进程期字段清空；侧会话启动设置里的权限档位与卡片同规则收紧。来源交接过主会话时，只在当前主会话原生续接时把卡绑定到它。
  - **导入之后怎么续接**（任务 731ea）。导入的主会话摘要有 agent 与原生身份，但没有本机进程、启动时间与运行代际。每个入口都按记录的原生身份续接（adapter 按 ID 寻址 `--resume <id>`），不用 Initial Prompt 全新开局：
    - **界面打开任务**：前端陈旧会话自动续跑，与本机会话同一条路径。
    - **CLI `task resume`**（`taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt`，支持 `--instance`）：同界面 Restart，不重投 Initial Prompt、不移列，agent 取上一次实际运行的那个。显式 Stop、搁置、主会话交接暂停、Backlog 与 Done 都拒绝；没有既往对话时拒绝并指向 start，不以空续跑冒充续接。结果里的 `resumed_native_session_id` 取自续接后的摘要。
    - **CLI `task start`**：只启动从没成功启动过的任务，判据与浏览器共用（`isTaskCardMainSessionNeverSuccessfullyLaunched`）：摘要上的原生身份、启动时间、进程，或卡片上启动成功的记录，任一在场就算有既往对话；首次 spawn 就失败的摘要不算，修好环境后仍可 start 重试。认领卡的卡片启动记录是随卡迁来的来源记录，主会话按 fallback 全新开局（`fresh_session`／`no_session`）时不算本机对话，界面挂过终端也照样能开局。已有对话的卡一律拒绝（`agent_session_has_prior_conversation_so_fresh_start_was_refused`），`next_action` 指向 `task resume`（跨实例目标带 `--instance`／`--project`）。e3357 的事故就出在这里：旧规则用 Initial Prompt 全新开局，新进程的 SessionStart hook 又覆盖了导入的身份，之后连 Restart 续接的也是新对话。旧对话确实接不上、且用户同意放弃时，才用 `task start --discard-prior-conversation`：只在 In Progress 列、主会话不在运行、卡没交接过主会话时执行，其余情况拒绝并说明。
    - **`task message`**（即时与 `--deliver-when-agent-idle` 排队）：程序化消息本来只唤醒「被看板空闲回收、记录干净」的会话。认领导入、本机尚未首次启动的主会话没有回收记录，改由卡上的认领记录作证（`isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch`：已激活认领或复制卡、`mainSessionContinuation === "native_resume"`、主会话、无本机启动时间与运行代际、有同 agent 的原生身份），同样无害：来源放行前已确认进程退出，本机从没拉起过它。排队唤醒的去重键在没有运行代际时用导入的原生 ID。唤醒失败时 CLI 带 `session_wake_outcome` 与 `next_action`（含转录预检等启动失败的原文），账本的失败说明同时记投递原因与唤醒原因，不再只回 `no_active_terminal_session`。
    - **转录预检**：按 ID 续跑 Claude 前，记录的转录路径与按 B 工作目录编码的位置都找不到时拒绝启动，写明查过的位置（`claude-code-resume-target-transcript-presence-preflight.ts`），不拉起注定秒退的进程，也不触发自动重启循环。
  - **fallback 成全新会话。** 其他 agent（Kimi、Cursor、OMP、Droid、Kiro），以及导出、导入或核对失败的会话：主会话不导入摘要（否则重载时会从卡片回填 agentId、被当成可续跑的旧会话），下次启动是全新会话；侧会话只保留元数据与进展（不能恢复）。原因逐条进认领记录的 `sessionImport.notices`。预检列出两端的 Codex 版本，不同时提示 Codex 会话多半会 fallback。
  - **fallback 时交给新会话的材料**（`sessionImport.freshMainSessionHandover`）：来源会话的阶段目标、最近 5 条进展、没迁过来的内容，以及来源主会话的计划正文与最后一条 agent 回复。后两样由 A 冻结时用主会话交接现成的材料组装器取出（`peer-task-main-session-fallback-handover-material.ts`，组装器由 runtime 注入，不启动 agent；组装与读计划文件一起受 10 秒时限）。计划正文每一档都取最新的一份：已批准的计划文件（按修改时间），其次是转录里内嵌的最后一份计划，最后是未确认的计划文件——只认 Claude 计划目录或来源工作树里、不是任务需求引用的那几份，只读普通文件、不跟软链，转录里顺带提到的别处文件不读，免得把无关内容带到另一台机器。计划文件超大时只读开头与结尾各 128 KiB；交给新会话时超长保留开头与结尾（计划截到 16000 字、回复截到 8000 字）；最后一条回复已带着这份计划时只交回复。装进 `side_store_snapshot`，标签 `main_session_fallback_handover_material`（旧版认领方忽略）。只认属于来源主会话的那份；取不到只记提示，不拦迁出。原生续接时用不到，转录里本来就有。
  - **启动时的说明**（`src/prompts/peer-instance-claimed-task-append-system-prompt.ts`）。只在两种启动时追加到系统提示：续接迁来的原生对话时，点明历史里来源机器上的路径已失效；主会话 fallback 后第一次全新启动时，让它在已有改动上继续、给出交接要点（计划正文与最后一条回复放在 `<source-session-plan>`、`<source-session-last-agent-message>` 里，标明取自来源、可能已过时）。其余启动不加。说明不占回合，不要求 agent 核对或汇报。
  - **各轮的工作区快照**（turn checkpoint，`peer-task-turn-checkpoint-transfer.ts`）。checkpoint ref 是 `refs/kanban/checkpoints/<base64url(会话 ID)>/turn/<n>`（主会话的旧 ID 等于卡 ID，侧会话与交接后的主会话是各自的会话 ID），「上一轮的改动」与 findings 的轮次锚都指向它们。A 冻结时把这张卡全部会话的 checkpoint ref 单独打一个 bundle（不进主 bundle，主 bundle「恰好三个 ref」的核对不变；每会话最多 200 个、整张卡最多 2000 个，超出时各会话按轮次从新到旧轮流取，轮次多的会话挤不掉别的会话的近期轮次），以 H 为排除边界（`^H`：B 抓完主 bundle 必然有它的历史），装在 `side_store_snapshot` 里、标签 `turn_checkpoints`，体量计入每任务上限，超出只记提示 `turn_checkpoints_not_transferred`。批量认领时不共享：各卡的 checkpoint 提交互不相同，共享历史已由 `^H` 排除。B 在会话导入时先 `bundle verify`、再以 `transfer.fsckObjects` 抓进本次认领的暂存命名空间 `refs/kanban/task-peer-claims/<claimId>/turn-checkpoints/`（bundle 里只能有这张卡来源会话的 checkpoint ref，有别的整份拒绝；白名单与来源打包同口径：卡 ID、主会话 ID 与摘要材料里的全部会话，含本机解析不了的那几条，免得一条不兼容的摘要让整份被拒）。写摘要之前先排除与本机同一会话已有的同号 ref 冲突（指向别的提交）的轮次：摘要不接、不发布，保留本机的，记提示 `turn_checkpoints_partially_imported`，于是摘要与 ref 永远指向同一个提交。会话摘要只在提交确实抓到时接上 `latestTurnCheckpoint`／`previousTurnCheckpoint`（ref 名换成本机会话的；latest 没抓到时整对不带），写完摘要再发布到本机会话的命名空间。只发布给原生对话迁过来、摘要也确实写入了的会话（全新对话里同号的轮次是不相干的内容）；发布时仍撞上同名冲突（并发写入）也不覆盖。发布完删暂存 ref；发布失败、有冲突，或摘要写成之后的步骤出错时保留暂存 ref（摘要指向的提交因此不会被回收）。B 上接着捕获的轮次号接着迁来的编（见下文「轮次号跨进程单调递增」）。旧版认领方不认这个标签，直接忽略（只是多下载一份）。
  - **Claude 的文件备份**（file-history，`peer-task-claude-file-history-transfer.ts`）。Claude Code 编辑文件前把原文件备份到 `<CLAUDE_CONFIG_DIR 或 ~/.claude>/file-history/<原生会话 ID>/<哈希>@v<n>`，`/rewind` 恢复代码时读它们；只迁转录时 B 上 rewind 只能回退对话。A 对原生对话已打进材料的 Claude 会话导出备份，只带工作树内文件的：按转录（主转录与子 agent 转录）里 `file-history-snapshot` 条目以相对路径引用的备份文件名筛（工作树外的文件——计划文件、dotfile、配置——记的是 A 上的绝对路径，到 B 上恢复不到原处，带过去只是把无关内容送到另一台机器，与 fallback 交接材料同一口径；转录读不到就一份不带）。只收普通文件，会话目录是软链时不跟进，装在 `side_store_snapshot` 里、标签 `claude_file_history`；单独上限 256 MiB，并且不超过每任务上限剩下的量（导出途中超出就停，不先写出整份再判），超出只记提示 `claude_file_history_not_transferred`。B 只给原生对话导进来了的 Claude 会话落位到本机的配置目录；已有同名文件时内容相同视为重放，内容不同的不覆盖、记提示 `claude_file_history_partially_imported`。旧版认领方同样直接忽略。转录里工作树内的文件记相对路径，换了工作树路径照样对得上。
  - **轮次号跨进程单调递增**（`captureTaskTurnCheckpoint`，同机同样生效）。调用方按摘要上的 `latestTurnCheckpoint` 算下一轮，而每次启动会话进程都会清空它；捕获时取「请求的轮次」与「这个会话现存最大轮次＋1」中的较大者，已有的 ref 永不覆盖。续接的对话里对话轮次本来就接着之前的，checkpoint 也接着编，与对话轮次对得上；迁来的 checkpoint 在 B 第一次启动之后照样保留。这改变了同机行为：以前本机重启后的续跑从第 1 轮重新捕获、逐个覆盖旧 ref（与「任务存续期全量保留」的既有策略相违），现在接着编号；同一会话 ID 下改开全新对话时，checkpoint 编号不再与新对话从 1 起的轮次对齐（投影层按 `turnCheckpointAlignmentConfidence` 降级）。
  - **这两项不在停写证据里。** 冻结时会话已停、执行围栏拦着新的启动，Kanban 不会再写它们；A 在 commit 时只重核工作树与附属存储。
- **附属存储**（`src/peer-kanban-instance-access/peer-task-side-stores/`）。A 冻结时每个存储各导出一份可移植文件集材料（blob 种类 `side_store_snapshot`，标签是存储名），与 Git、原生会话共用体量上限；B 在会话导入之后（要用会话 ID 映射，映射存在 `sessionImport.targetSessionIdBySourceSessionId`）、激活之前按下面的顺序经各自唯一写点导入，逐个存储在 `sideStoreImport` 里打完成标记，重启后从没做完的继续。每个存储的导入各自幂等，瞬时失败（文件锁超时之类）重试几次；仍导不出来或导不进去只进提示（`side_store_not_transferred`／`side_store_not_imported`，带 `sideStoreName`），不拦认领。只迁定义与内容，不迁来源机器上的过程状态。
  - **停写证据同样覆盖附属存储。** 执行围栏只拦 agent，界面与 CLI 仍能在冻结之后改这张卡的 prompt、finding、验证定义与可视化。A 在 commit 时逐个重导出、与冻结时的材料比对哈希（冻结时就没导出成功的不比），变了就按 `source_changed_after_freeze` 中止，提示重新认领，不让 B 拿走过时的版本。
  - **没有原生续接的会话**（主会话 fallback、侧会话只剩元数据）：本机历史里没有来源的轮次与消息，findings 的轮次锚降为会话级，草稿的「已用」证据不带（只留「已用」标记）。交接过的主会话没能导入时，来源主会话名下的附属内容归到本机卡 ID 上的全新主会话。
  - **部署后验证定义**：定义连同资产目录（脚本、fixture，保留可执行位）迁到本机卡上，资产目录改成本机的规范目录（来源自定义的绝对路径不带，否则清理会删到本机同名路径），过与 `verification register` 同一道护栏（`src/deployment/authored-verification-definition-registration-guards.ts`）；带脚本、入口文件却没随资产过来的不注册。验证结论（`verifiedAt`、结案原因、待确认）属于来源的部署组，永不导入。`verificationId` 一律由 claimId 与来源 id 推出（并发的两次认领不会争同一个 id）；本机这张卡上已有这个 id 视为重放，不重新注册（重新注册会换注册号并取消正在执行的验证）。
  - **commit provenance**：提交对象随 Git 材料到了本机、SHA 不变，所以来源记下的各世代（创建锚点即来源的 base 边界、观测到的任务提交、已提交改动量的留存历史）原样换到本机卡上，替换物化时记的占位世代；来源的工作树快照（绝对路径、reflog 令牌）不带，本机下次探测自己重算。
  - **任务可视化**：全部已发布修订（修订历史与版本号）迁过来，归属（workspace、任务、会话、仓库路径）改成本机的；入口 HTML 带任务署名时按本机卡重写署名，`revisionId` 随内容重算；当前版本号与发布时间以来源登记表为准（同样内容再发布时修订目录沿用第一次的）。待处理的预览请求不带。本机的发布序号按导出时登记表里的最大序号抬高（重放也抬），免得本机的新发布被判成更旧的版本。可视化 ID 由发布时的 key（没给 key 时是来源机器上源 HTML 的绝对路径）推出，所以没给 key 的可视化在本机重新发布时会成为一个新的可视化。
  - **任务作用域的 prompts**：按会话 ID 分桶（不是卡 ID），只迁这张卡名下各会话的桶，字段原样保留；草稿的「已用」证据改写到本机的 workspace 与会话。导入走 prompt library 的新 mutation `import_task_scoped_prompts_from_peer_instance_claim`：同一个桶里已有同 id 视为重放，同 id 在别的桶里时换成由桶与 id 推出的确定新 id。
  - **Exploratory findings**：条目本身没有卡 ID，只迁 provenance 链接指向这张卡会话的条目，链接只留指向这张卡会话的；`turnCheckpointCommit` 只在本机这个会话的 checkpoint 里有这个提交时沿用（来源的 checkpoint 随认领迁过来并发布了，见上文「各轮的工作区快照」），否则置空。写入走 `exploratory-api.ts` 的第七个写点 `importFindingsFromPeerInstanceClaim`（runtime 内部调用，不对外开 procedure），条目带 `importedFromPeerInstanceClaim` 以便重放跳过；同 id 被本机另一条占着时换成确定 id，取代关系随之改写；导入后必须在容量裁剪中全部存活，否则整体放弃并记提示。
  - **来源上的关系**：A 冻结时把来源卡的一度关系邻域作为只读快照带上（`side_store_snapshot`，标签 `source_relation_neighborhood_snapshot`：认不得这个标签的旧版认领方直接忽略）。B 激活时另存一个文件（`peer-task-claim-source-relation-neighborhoods/<claimId>.json`，`readPeerTaskClaimSourceRelationNeighborhoodSnapshot`），记录里只记 `sourceRelationNeighborhoodSnapshotState`。引用都在来源实例的命名空间里，记录型关系不据此在本机重建；两端都认领到本机的断言型关系见下文「跨实例关系接续」。
- **创始来源与迁移来历是两维**（契约由任务 `10d58` 定义，见 `docs/task-creation-origin-metadata.md`）。
  - B 上的建卡事件意图是 `PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND`，由系统组件写入、不带 `onBehalfOfInitiatingWorkUnit`，投影不为它投影 created_by，所以不会把发起认领的人记成创建者。
  - 材料下载完后，认领作业直连 A 读 `workUnit.getTaskCreationOrigin`，按本机 schema 校验后用 `buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead` 换算到本机命名空间（只换算这一次），存进认领记录的 `sourceTaskCreationOrigin`。读取期间观察到撤权的应答丢弃；commit 之前撤权丢弃认领时这个字段与其他读来的内容一起清掉。读取失败（网络、超时、来源账本暂不可读）记为可重试，激活与启动恢复时再读，至多 5 次；来源给出本机不认识的格式时不重读。
  - 激活（以及复制为独立新任务）之后在后台写 `task_creation_origin_imported_from_source_kanban_instance_card`：主语是本机卡，行动者是发起人（发起认领时解析好的账本行动者存在 `claimInitiatorLedgerActorEnvelope`；界面发起时带 `boardMutationInitiatorOfClaimedTaskCards` 标注才算用户手势），幂等键 `<claimId>:creation-origin-import`。写进账本后在记录上记 `creationOriginImportEventRecordedAtEpochMs`，没记上的由 runtime 启动恢复再写一次。读不到来源的创始来源时不写，卡上显示「未记录」。投影规则没有改，投影版本不变。
- **复制为独立新任务**同样导入会话与附属存储（来源永久不可用时这是唯一的出路），也写创始来源导入事件；启动时的说明对复制出来的卡同样生效。复制决定（`copyAsIndependentTaskRequest`）先落盘、再导入内容：中途重启后作业见到它就把复制做完，认领作业本身不再继续。之后与来源的对账见「状态机」一节。

## 跨实例关系接续

在现有关系账本机制上补两件事（M9），投影版本由 8 升到 9。验证只在隔离账本里做（集成测试同时隔离 HOME 与 `KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT`）。

- **A：由另一实例接续。**
  - A 写 `released` 之后（锁外，不阻塞 commit 应答），在后台追加任务变更事件 `task_continued_on_other_kanban_instance_after_peer_task_release`：主语是 A 上已迁出的卡；payload 带 B 上的接续卡（10d58 的另一实例引用 `kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema`，内层必须是看板卡）、B 的显示名快照、claimId 与 released 时刻。行动者是系统组件 `peer_task_release_service`，不填 `onBehalfOf`。幂等键 `peer-task-release:<grantId>:<claimId>:continued-on-other-kanban-instance`。
  - 写进账本后在迁出记录上记 `continuationLedgerEventRecordedAtEpochMs`；没记上的由重发的 commit（命中已 released）、B 的 acknowledge 与 `recoverPending` 补写（重放靠幂等键跳过）。没记上的已迁出记录不参与日志裁剪。只在 A 上记：B 已经有来源徽标与创始来源的 `migrationHistory`。
  - 投影：记录型关系 `provenance_claimed_across_kanban_instances_from`（正向「was claimed across Kanban instances from」，反向「was claimed across Kanban instances as」），主语是 B 上的接续卡、锚点是 A 上已迁出卡（迁过项目的按规范引用），属性带 `peerTaskClaimId` 与 `owningKanbanInstanceDisplayNameAtEvent`。卡片身份投影另记 `continuedOnOtherKanbanInstanceAfterPeerTaskRelease`，所以 A 上其他卡的邻域摘要里，已迁出卡的标签后缀是「moved out; claimed across Kanban instances as task Y [ws] on Kanban instance NAME」（NAME 先取本机配对记录的显示名，再取事件里的快照，最后是实例 ID；结构化字段 `continuingKanbanInstanceDisplayName` 在邻域摘要里同口径；优先于 Done 后缀，卡之后在 A 上永久删除时两个后缀都写）。A 的 Relations 面板邻居行另有紫色徽标「已迁到 NAME · 任务号」。
- **B：来源上已生效的断言随认领导入。**
  - 触发：每次认领激活（含复制卡与来源对账后转为认领），以及 runtime 启动恢复里激活了、还没处理完的认领。按来源实例串行，扫描进行中再来的触发合并成一次补扫。
  - 范围：来源关系快照里已生效（`applied_and_effective`）、本机认得的断言型 reference kind，并且两端都对得到本机仍属于这次认领、已激活的卡。端点按来源卡「任务号 + 代次」对（关系端点是规范引用，认领记录里是迁出时的 workspaceId，两者不一定相同）；本机卡先在认领时的项目里找，找不到再到本机其他已登记项目里按认领 ID 与代次找（卡在 B 上换过项目），端点仍用认领记录里的规范 workspaceId。先激活的卡另一端还在来源上时跳过；后激活的那张激活时两端都在本机，就在那时导入。专有属性只带本机这个 kind 接受的键。
  - 用哪份快照：每次扫描读本来源全部已激活认领的快照（含已处理完的），一条关系只按两端快照里 `capturedAtEpochMs` 较新的那份判断：那份里有（仍生效）才导入，按那份的状态版本；那份里没有就是在两次冻结之间被撤销了，不导。只有一端有快照时用那一端的（所以后激活的卡没有快照时，先激活那张快照里的关系照样导入）。
  - 写入方路径 `peer_instance_claim_import`：行动者是系统组件 `peer_task_claim_service`，确认矩阵新行 M29「已在来源实例生效的断言随认领导入」（默认 S1，确认策略版本升到 3），决策来源 `already_effective_on_source_kanban_instance_imported_at_peer_task_claim`。来源上的断言方也认领到了本机时，断言方映射成本机那张卡，否则为空。关系上记 `importedFromSourceKanbanInstanceAtPeerTaskClaim`：来源实例与显示名、来源关系 ID 与状态版本、首次建立时间、来源断言方类别、来源上的决策来源、两端的 claimId，以及来源上的全部贡献方（经重断言并入过内容的 agent）：认领到本机的映射成本机卡（`sourceContributingAgentWorkUnitRefsClaimedToThisInstance`，投影并进贡献方列表），其余只记个数（`sourceContributingAgentCountNotClaimedToThisInstance`，含来源那一跳导入时就没映射上的）。
  - 呈现与撤销：判定「本方断言或已确认」时把来源上的决策来源一起算（`listDecisionSourcesOfAssertedRelationIncludingSourceKanbanInstance`，runtime 文本、Relations 面板与卡片「关联 N」预览共用）；有映射不到本机的来源贡献方时不当作读者自己的断言（d-confirm §3.5：读者不能把他方写的内容当本方断言），只有用户或独立核验者的确认才算已确认。来源上经用户同意的，本机 agent 撤销照样要过用户；导入本身不算本机用户同意。邻域文本写明「imported from Kanban instance X when the tasks were claimed (there: …; here: …)」，`there` 只写来源上的决定，本机事后的用户确认写在 `here`；单方面声明里写明来源上还有几个映射不到的贡献方。界面在关系行上加紫色徽标「认领时从来源设备导入：X」，断言方没认领到本机时显示「the user on X」或「an agent on X」，不显示本机导入组件的内部名字；建模编辑器标「人工声明（来源设备）」或「agent 声明（来源设备）」。本机 agent 以「有误」撤销导入关系时，墓碑抑制的是撤销方自己的策略身份（账本里导入关系的断言方身份是导入路径本身，重新导入另由幂等键挡住）。
  - 幂等：键是「来源实例 + 来源关系 ID + 两端 claimId（排序）」，账本 worker 在 CAS 事务开头就查，已记过就整批跳过（返回空提交）。本机已有同一自然键的生效关系时直接视为已有、不写。导入后被本机用户撤销的关系，再次扫描不会复活；本机撤销墓碑同样挡住导入。
  - 失败：账本暂不可用、看板或快照读取的 I/O 失败、读认领记录或写完成标记失败，都算可重试：整次扫描（或牵涉这条关系的两端认领）不打完成标记，60 秒后重试，至多 5 次，之后等下次触发。项目已不在登记簿、快照文件不存在或内容读不懂才当作没有。端点或属性在本机不成立（例如跨 project 对应的两端落在本机同一项目、卡已永久删除）只记进提示 `source_asserted_relations_not_imported`（两端的认领都记），不再重试。每条认领处理完记 `sourceAssertedRelationImportSettledAtEpochMs`。
  - 记录型关系不复制：它们描述的是来源上发生过的事，继续从来源关系快照读。

## 只迁卡片、批量与整项目

- **只迁卡片。** 卡不是 inplace、确定没有工作树（路径查询报 ENOENT；权限或 I/O 错误时按「不确定」处理，不当作没有）、也没有任何会话（例如从未启动的 Backlog 卡）时，可以只迁卡片与附属内容，到本机启动时再按 baseRef 建工作树。有会话却没有工作树的卡、派生任务（首次启动要等来源任务合入）与带预置会话种子的卡仍是阻塞项：这些条件绑在来源本机的记录上，只迁卡片会丢掉。B 在预检与发起时确认本机仓库能解析这张卡的 baseRef（`card_only_base_ref_missing_on_claiming_instance`），解析不了就不认领。版本兼容：请求与 commit 的 schema 是 strict 的，A 在预检里声明 `cardOnlyTransferSupported`，每张卡带 `transferMode`；B 只在 A 声明支持时才在请求条目里带 `transferMode: "card_only"`，不带时 A 照旧报 `task_worktree_missing`。A 冻结时不采集 Git，清单的 `git` 为 null；commit 时的停写证据是「卡还在、工作树仍不存在」，冻结之后被启动过就中止。B 物化只建被围栏的卡，回读证据的 Git 三项为 null，激活时会话为空。
- **一次往返受理。** 一次发起多张卡（同一来源项目），而且 A 在预检里声明 `batchedReleaseSupported` 时编成一批（`batchId`）：B 先把全部认领记录落盘，再用一次 `request` 发全部条目，应答逐条写回；失败时记录留在 preparing，各作业逐条重试（按 claimId 幂等）。
- **共享 bundle。** A 先把一次请求里的条目全部写进日志，再启动这一批的冻结作业（冻结早于后面条目的受理，屏障会提前闭合）。冻结时先各自停会话、采集 H／I／W，再在内存里的批屏障等兄弟：仍在 requested 的兄弟全部采集完、或等满 60 秒后，用已采集兄弟的全部 refs 打一个 bundle（共享历史只出现一次），硬链接（失败则复制）进每张卡的材料目录，各卡清单引用同一个 sha 与各自的 refs；之后才采集完的卡、以及共享 bundle 打不成的卡都改为单独打包，不让整批中止。共享 bundle 先写在独立的批工作目录（`peer-task-release-batch-scratch/`，不与按 claimId 的材料目录同根：批 ID 由认领方给出），收进各卡之后只删这一个文件，runtime 启动时清掉上次留下的。屏障期间这张卡的 closure 锁保持占用，同卡上的取消迁出最多等一个屏障时限。A 重启后屏障随冻结作业重建（采集按固定时间戳，提交不变）。B 下载时按 sha 去重：同批兄弟正在下或已下完同一份，就等它、然后本机链接过来（「有没有人在下、没有就登记」在同一段同步代码里完成）；下载与物化同时进行的不超过 4 条；各卡照常只 fetch 自己的三个 ref（共享 bundle 里兄弟的 ref 只允许是迁出命名空间下 head／index／worktree 形状）。
- **合并查询。** 同一来源实例、同一来源项目、作业正在本进程里跑的认领共用一次 `getStatus`（最多 200 条，查询本身为它们全部续租；作业被刻意停下等租约到期的不带），结果在一个轮询间隔内复用；commit 之前的最后确认不用缓存。结果带撤权代次：观察到撤权就清掉，撤权前发出、之后才返回的查询不写回。批量受理的应答只认这次发出去的 claimId；预检与受理的请求时限按卡数放宽（每张 1.5 秒，最多 5 分钟）。
- **整项目。** `peerTaskClaim.listClaimableSourceTasks` 读来源项目的看板（read 档），按列与状态初筛出可认领的卡（Backlog、In Progress、Review、Validation；Done、搁置、迁移中与已迁出的不算），能不能迁出仍由预检判。CLI `--all-claimable`（超过 200 张时只发起前 200 张、`ok` 为 false 并提示再跑一次；不能与保留权限档位同用）；界面上远端项目行的「认领整个项目到本机…」：一次预检，列出被挡下的卡与原因，只发起其余的（带各自的卡代次），受理后按卡列出进度。批量时权限档位一律按本机默认档收紧，需要保留更宽档位时逐张认领。
- **效率。** 服务层夹具里 5 张共享一段 400 KB 本机没有的历史的卡：批量只发 1 次 `request`、共用一个 bundle 且只下载一次，从来源读的材料字节不到逐张认领的 40%，总请求数不到 80%（`peer-task-claim-service.test.ts`「批量认领」）。

## 界面

- **认领入口。** 统一看板里另一台实例的项目，卡片工具栏上有「认领到本机」（`web-ui/src/components/peer-task-claim/`）。按本机最近读到的所属实例状态说明不可用的原因（读不到、协议不一致、只读档、对方没开放认领、卡本身正在迁移），未知时放行，由所属实例判定。
- **认领对话框。** 预检（阻塞项、每个会话的续接方式、预计体量与最大的几项、不会随迁移带走的内容如 stash 与被忽略的文件、两端 Codex 版本）→ 选本机目标项目（见下条「目标项目」）、忙碌策略、来源卡权限档位比本机默认宽时的「保留」勾选（勾选即本机用户授权；保留的上限是来源卡自己的档位，侧会话里更宽的设置照样收紧）→ 发起，带 `boardMutationInitiatorOfClaimedTaskCards: "web_ui_user_gesture"` 与预检时看到的卡代次（`expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId`：来源上的卡在两次请求之间换代就不认领）。换目标项目时上一份预检作废，新结果回来之前不能发起。受理后对话框收尾为绑定这条认领的进度视图（轮询 `getStatus`），不留可再次提交的表单；同一张卡已有进行中的认领时直接打开那一条。进度视图里 commit 之前可放弃，materialized／commit_sent 可「复制为本机的独立任务」（明确确认，说明后台对账与两种结局；确认按钮文案即授权原话）。
- **目标项目**（单卡与整项目对话框共用 `peer-task-claim-target-project-field.tsx`）。候选分三类：
  - 已登记的项目：origin 相同或目录名相同的；按仓库匹配不到的本机已登记项目也列出来，标明须确认是同一个仓库。
  - 在本机找到、尚未登记的同一仓库：预检时 runtime 在本机常用项目目录里找（`peer-task-claim-target-repository-discovery.ts`）。搜索根是 macOS 上的 `~/Documents/GitHub`（按磁盘上实际的大小写），再加已登记项目最常见的父目录；仓库本身在根下第 1–3 层（根/<仓库>、根/<分组>/<仓库>、根/<分组>/<子分组>/<仓库>）。不进隐藏目录、`node_modules`、软链与仓库内部，`.git` 是文件的（linked worktree）跳过；只读目录与 `.git/config`，不起 git 进程。HOME 本身及其祖先（含 `/`）不作搜索根（已登记项目最常见的父目录恰好是 HOME 时跳过，免得扫 Desktop、Downloads、Library 触发 macOS 的文件访问授权）；`~/Documents` 与其下 `GitHub` 这两级可以是指向目录的软链，往下仍不跟软链。目录访问数（3000）、逐条目检查数（30000）与时间（2 秒）有上限，时限在条目循环内也检查，没搜完时如实提示。任一 remote 的规范化 URL 等于来源 origin 算「origin 相同」（origin 这个 remote 优先），只目录名相同的算低置信。已登记项目、或与已登记项目同一个 git common dir 的（再登记就是重复项目）不列。扫描结果缓存 30 秒，是否已登记与预览指纹每次重算。
  - 从来源 origin 克隆：已登记与未登记里都没有 origin 相同的、来源又有 origin 时给出，默认路径为 macOS 上的 `~/Documents/GitHub/<仓库目录名>`（否则最常见父目录加目录名），已存在就不预填。用本机自己的 Git 凭据：去掉凭据时 http(s) 的用户名（常是令牌）连同口令一起去掉，ssh 等协议只去口令、保留登录账号（`ssh://git@host/...` 的 `git`），否则克隆会以本机默认用户名登录而认证失败。没有目标仓库时来源按完整历史估算体量；按估算超限（细分码 `estimated_transfer_size_exceeds_limit`）只记提示、不挡克隆，克隆之后按本机已有的提交重新预检，按改动文件原始大小判的超限照旧挡住。

  预选只做一次：已登记候选里唯一的 origin 匹配 > 没有已登记的 origin 匹配时，本机找到的唯一 origin 匹配 > 什么都没找到时的克隆。只按目录名对上的从不预选，也不妨碍同源候选被预选。选中的未登记仓库每次预检都在候选里，带这次算的预览指纹（扫描截断或缓存过期没扫到它也一样）；界面据此刷新选择上的指纹。选未登记仓库时预检按它算 have 提交与只迁卡片的 base ref（只读，不登记）；改克隆路径不重新预检。发起时 `start` 带 `targetProjectRegistration`（`register_local_repository` 带路径与 `projects.previewAdd` 同一套的预览指纹；`clone_repository` 带 URL 与目标路径），runtime 先查已有认领、再向来源预检：克隆地址必须与来源仓库的 origin 同源（地址由界面提供，服务端核对），一张卡都发起不了时不登记、不克隆（应答 `target` 只在目标本来就已登记时报出）。之后在落盘认领记录之前走「添加项目」的同一条实现（`projects.add`）登记或克隆后登记，失败就整体不发起；登记完再按目标仓库预检一次（体量按增量算）。授权规则也同「添加项目」：界面请求以页面 nonce 校验通过的用户手势为授权（对话框列出要登记的完整路径，按钮文案写明「登记项目并认领」「克隆、登记项目并认领」）；非界面调用须附授权原话、来源与预览指纹，且不能克隆。重试安全：上次已经登记成功、应答丢了时，这次看到它已登记就直接用；克隆目标路径上已登记的仓库只有确实与要克隆的地址同源才沿用，碰巧是另一个已登记项目（或它的子目录）时拒绝，绝不认领进去。认领没能发起时对话框列出各张卡的阻塞原因；整项目对话框一张都没受理时留在表单。
- **对话框由页面级宿主持有**（`peer-task-claim-dialog-host.tsx`，挂在 App 根）：卡会随迁移进度换角色、被移进默认折叠的「已迁出」组而卸载，对话框挂在卡上就会在用户盯着进度时消失。卡体只登记要打开哪一个。
- **卡上的状态**（放在卡体 `task-card-body.tsx` 里、自带动作，主看板、Focus View 与它的孪生卡头、置顶板、跨项目切换器都渲染同一个卡体，所以每个宿主一致）：
  - A：迁出进行中显示「正在迁到 X（停会话中／等确认）」，本机项目里给「取消迁出」（确认后调 `taskPeerRelease.cancelAsOwningUser`）；已迁出显示「已迁到 X」，点击打开迁移后的卡（X 就是本机时用本机项目的裸 ID，否则要求本机与 X 配对）。
  - B：等待来源确认时显示「等 X 确认迁出」，点开看进度；认领来的卡与复制出来的卡带「来自 X／复制自 X」徽标（hover 显示来源任务、迁入时间与主会话续接方式），点开是来源详情：来源实例上的关系（冻结时的快照）、复制卡的对账状态与「停止对账」、「打开来源上的卡」。复制卡另显示对账状态（正在对账／与来源分叉／已停止）。
  - 认领记录与关系快照存在认领方本机。在别的实例的统一看板里看这些卡时（卡所在项目是限定 ID），进度、关系与停止对账都不可用，只显示状态并说明在那台设备上查看；唯一例外是那张卡正在迁到本机（远端来源卡上的提示与工具栏按钮都能打开本机这条认领的进度，对话框关掉之后从这里找回）。判断「是不是本机」用本机的持久实例 ID（`peerInstanceAccess.getLocalInstanceOverview`，只读一次、缓存）。
- **「已迁出」分组。** 已迁出的墓碑卡单独成组（优先于搁置），只在确有这样的卡时出现，主看板与 Focus View 都默认折叠：默认只看迁移后的卡，展开这一组才看到来源上的已迁出卡。不能拖进拖出；离线只读视图里也不按原 Stage 显示，只计数。迁移进行中与已迁出的卡不给启动、移列、编辑、改名、置顶与搁置，迁移进行中的卡不能删、不能拖。
- **跨项目切换器（All Projects 首页与 Recent 面板）里不另开一行**，而是在 Recent 的阶段筛选里加「已迁出」：默认不选，选中后已迁出的卡出现在 Recent 里，精简行写明「已迁到 X」（详见 [跨项目切换面板](context-cross-project-recently-active-task-switcher.md) 的 Recent 一节）。其他分组一律不收已迁出的卡，迁出前置顶或搁置过的也只按 7 天时间窗取景，精简行不显示置顶图标、运行与未读角标。迁移进行中的卡照常在原分组，精简行不显示迁移状态，展开卡才显示。统一看板里同时看得到已激活的接续卡时，来源卡即使还没显示成已迁出（读到的是旧条目）也只在「已迁出」里；普通搜索不收已迁出的卡。两条都只认明确的认领关系，同号的独立卡照常显示（9256f，详见 [跨项目切换面板](context-cross-project-recently-active-task-switcher.md)）。
- **转发看板里的卡引用。** 经统一看板转发读另一实例的卡时，改写器把认领字段里的 `claimedTaskOnPeerInstance`（迁移后在认领方的卡）与 `sourceTask`（迁来之前在来源的卡）当不透明子树：它们的项目 ID 属于字段里写明的对端实例，加上所属实例的限定会让「已迁到 X」「来源详情」的跳转失效（同字段里的 `claimInitiator` 属于所属实例，照常改写）。

## CLI

```bash
kanban instance settings --releases-tasks true            # 在 A 上开启
kanban task claim --from-instance <A> --from-project <A 上的 workspaceId> (--task-id <id>… | --all-claimable) \
  [--target-project-path <B 上的项目或仓库>] [--busy-strategy wait_until_ready|interrupt] [--wait-seconds N] \
  [--project-registration-user-quote … --project-registration-source-reference …] \
  [--keep-source-agent-permission-mode --authorization-user-quote … --authorization-source-reference …]
kanban task claim-status [--claim-id <id>]
kanban task claim-discard --claim-id <id>
kanban task claim-copy-as-independent --claim-id <id> --authorization-user-quote … --authorization-source-reference …
kanban task claim-stop-reconciliation --claim-id <id> --authorization-user-quote … --authorization-source-reference …   # 停止复制之后与来源的对账
kanban task release-cancel --claim-id <id> [--project-path <A 上的项目>]   # 在 A 上取消进行中的迁出
```

- 来源用 `--from-instance`／`--from-project`，不用任务命令的全局 `--instance`：全局 `--instance` 的意思是「把命令转给那台实例执行」，含义相反。
- 不需要幂等键：B 按来源任务身份去重，原样重跑同一条命令拿到的就是那条进行中的认领。代次在预检时自动绑定。
- 目标项目：省略 `--target-project-path` 时按界面同一套规则找（已登记项目，或常用项目目录下找到的同一仓库），只在唯一一个 origin 相同的候选时自动选；只按目录名匹配到的可能是无关仓库，必须显式指定。目标仓库还没登记时，只有附上 `--project-registration-user-quote` 与 `--project-registration-source-reference`（用户授权登记它的原话与出处，与保留权限档位的授权分开）才随认领登记，否则返回 `code: "target_project_registration_requires_authorization"` 与要补的参数，不隐式登记。CLI 不克隆：本机哪里都没有时返回 `target_repository_not_found_locally` 与克隆建议（URL 与默认路径），先克隆再指定；同一仓库已以别的路径登记时返回 `target_repository_registered_under_another_path`。`--target-project-path` 的相对路径按这条命令的工作目录解析成绝对路径再预览（不交给 runtime 按它自己的工作目录解析）；两个登记授权参数按去掉首尾空白后成对校验。
- `--from-project` 也接受统一看板上的限定形式 `<实例>~<workspaceId>`。`ok` 只在没有被拒、也没有以失败或丢弃结束的认领时为 true。

## 部署后验证

任务 ad16b 注册了 6 条（`kanban verification list --task-id ad16b`）：1 条自动脚本（部署后的运行实例启动了认领服务、CLI 带上 M3.5–M7 的命令与选项）与 5 条引导人工（真实双机的 Claude 原生续接与工作树一致、B 上 `/rewind` 恢复迁移前轮次的代码与轮次号接续；Codex 原生续接；整项目批量共用一个 bundle；复制后 A 重新上线时的自动对账；B 上目标项目的发现、登记与克隆，含真实 Git 凭据与 macOS 文件访问授权）。都是测试证明不了、自然使用也不会马上暴露的；界面点几下就能看出来的不单独注册。

## 边界（尚未落地）

- **会话的已知缺口。**
  - 认领来的任务启动时追加的说明（含 fallback 交接）只接在 PTY 启动链路上；OMP 走 ACP 通道（`acp_stdio_subprocess`，非默认）时收不到。随 OMP 适配一起做。
  - Cursor、Kimi、OMP 的跨机原生续接没有做（本机没有这三个 CLI，无法实测），按 fallback 处理；留到另一台设备上适配。
  - Codex 的 A→B→A：A 的受管 Codex 目录里还留着迁出前的旧副本，导回 A 时按「本机已有这段对话的另一份副本」拒绝，该会话 fallback 成全新会话。要接上，需要在确认旧副本是新内容的前缀后安全替换，留作后续。
  - 带 Codex 原生排队消息（`queue_1`）的会话：本机库的插入触发器会自动写修订号，与复制来的行冲突，导入失败（会被干净撤回）后 fallback。同机迁移的复制原语有同样的问题。
  - 侧会话已结清的 operation 记录不随迁。
  - Claude 转录里有 `session-owner`（账号与组织 UUID）。实测（2026-12-01，Claude Code 2.1.333，ws-b）：e3357 的转录属于 M2 的账号，ws-b 登录的是另一个账号，用户在终端 `/resume` 接回后发消息，照常收到回复，转录里没有被拦的痕迹。不过这是进程内 `/resume`，启动参数 `--resume <id>` 加换账号的组合还没有单独实测。Codex 端到端只在本机实测过。
  - 认领导入的转录在 B 上丢失（导入后被删）时，转录预检会拒绝续接并说明原因，但不会自动转成「fallback 成全新会话」，也不会补上交接材料。目前只能经用户同意后用 `task start --discard-prior-conversation` 以 Initial Prompt 全新开局，新会话拿不到来源的上下文。
  - `task start` 与 `task resume` 只管主会话；侧会话的续接仍走 `task conversation-session resume`。
  - 跨实例 `task message`（`--instance`）唤醒失败时，原因只随账本的失败说明（`terminal_delivery_failure_detail`）带回，发起方 CLI 拿不到结构化的 `session_wake_outcome` 与 `next_action`：补上需要跨实例响应加字段，并按对方预检声明的能力才发。
- **turn checkpoint 的已知缺口。** 启动会话进程时摘要上的 latest／previous 仍会清空，所以 B 第一次启动后的第一轮「上一轮的改动」没有前一个快照可比（与本机重启后相同）；轮次编号与已有 ref 不受影响。
- **附属存储的已知缺口。** 命令执行历史、RVF 记录、结案历史、交接产物、通知等不迁移，留在来源上可读。
- **关系接续的已知缺口。**
  - 两张快照都没有的关系不会重建。只有一端有快照、而来源在两次冻结之间改过这条关系时，按那一端冻结时的状态导入（没有更新的证据）。
  - 来源上在两端都认领之后才建立或撤销的关系不跟进：快照是冻结时的。
  - 接续事件只在 A 上记；A 上没有 B 的 grant 时，接续卡只能显示为文字，不能点开。
- **界面的已知缺口。** 「已迁出」在单项目看板里是默认折叠、有卡才出现的分组，在跨项目切换器里是 Recent 的筛选项（用户 2026-11-28 确认两者并用）。克隆在「认领」这一下请求里同步完成，大仓库会让按钮停在「正在克隆并发起…」直到克隆结束；没有克隆进度。来源没有 origin 时不提供从来源取完整历史再克隆（方案里的最后一档）。
- **分叉之后。** 复制卡与来源卡分叉（`diverged`）之后的差异比对与合并（工作树、会话）没有做，界面只提示。
- **批量的已知缺口。** commit 与 acknowledge 逐卡各一次，各卡并行。不合成一次提交（2026-11-29 定）：大头的数据（共享 bundle）已经只传一次，commit 与 acknowledge 都是几 KB 的哈希与引用，20 张卡省下约 38 次小请求，体感不到；做成全有或全无反而会让一张冻结后被改的卡拖住整批。真正的开销在 A 的停写核验，已改为按 stat 走（见「材料」的 Git 一节）。批屏障只在内存里，A 重启后同批里已冻结的卡不再参与共享（各自已有 bundle）；整项目一次最多 200 张。
- **Git 的已知缺口。** bundle 抓取时 fsck 是否生效还没有测试；两端的换行或编码配置（`core.autocrlf`、`eol`／`text`／`working-tree-encoding` 属性）不同时，树一致不保证磁盘字节一致。

## Wave 2a：Task Capsule v1、断连冷导入、SPI 框架与 Done 墓碑终态同步

- **纯数据、宿主无关的 `Task Capsule v1`**（`src/core/task-capsule-contract.ts`、`src/peer-kanban-instance-access/task-capsule/`）：
  - 统一输出 JSON manifest（`.strip()` 演进兼容）+ 内容寻址 `sha256` blob 清单，支持内容寻址目录载体与外层 `identity` 单文件 v2 归档载体，供本地离线恢复、外部云增量备份与 L3 NATS JetStream Object Store / KV 直接消费；
  - 复用 `MigrationCoverageExclusionPolicy`（已补全 `.env`/`.env.*` 硬排除与 `.env.example` 等安全模板白名单，并在 `kanban backup exclusion-policy` 中同步导出）、Canonical Plan Store、双端 2 GiB 明文硬上限以及只读 SQLite Online Backup + WAL 折叠快照（`createConsistentCollapsedSqliteSnapshot`）；
  - 受管暂存区 `KANBAN_TASK_SCRATCH_DIR` 位于 `<runtimeHome>/task-scratch/<workspaceId>/<taskId>`（不放 `workspaces/<id>/`，已接入重复项目合并、本地重部署 `preservedInPlace`、启动环境变量擦除与永久删除清理；64 MiB 软上限最新优先保留 + 双端凭据排除）。
  - CLI：`kanban backup capsule-export`、`kanban backup capsule-verify`。
- **源机彻底断连的高保真冷导入（`peerTaskClaim.importOfflineCapsule`，策略 A）**：
  - 仅挂载在本机 `localPeerTaskClaimProcedure`（对来访实例默认 `FORBIDDEN`），零落盘预检全部 blob 哈希、2 GiB 上限、凭据合规性与 `git bundle`，经中间态 `awaiting_source_release` 直接还原原 Stage（绕过 Backlog 门禁），保留可信会话活动/交棒时间戳与时间元数据兼容位；
  - 强制在全部导入会话摘要上写入 `restorationContinuationGuardState: "restored_agent_conversation_waiting_for_explicit_user_input"`，**绝不自动启动 Agent 或重发 Initial Prompt**；
  - 默认可立即手动继续执行并挂载后台 `sourceReconciliation`，待源机重连（由 `registerPeerInstanceBecameReachableListener` 立即唤醒）后经 `taskPeerRelease.reconcileOfflineCapsuleTakeover`（`peerRuntimeDirect("operate")`）核验源机未改动则自动合龙 `released`，已改动则显式标出 `diverged`；目标机同 UUID 原生对话分叉继续复用 v1 三元 `mainSessionContinuation` + 可选 `mainSessionNativeConversationDivergence` 围栏。
  - CLI：`kanban task claim-import-capsule`。
- **`HarnessPortabilityAdapter` SPI 框架（L0–L4）**（`src/core/harness-portability-contract.ts`、`src/peer-kanban-instance-access/harness-portability/`）：
  - 抽离 Claude（L4）、Codex（L3）、Fallback（L1）与已退役 Cline（L0），统一 `HarnessNativeConversationDivergedError` 异常层次、per-adapter 会话 ID 校验、附属资产 `auxiliaryArtifactSpecs`、在线一致快照导出、Done 无工作树只读导入与独立非看板会话枚举插槽，为 Wave 2b（Antigravity L3/L4、Kimi L1/L2）提供稳定扩展边界。
- **Done 只读归档与 B→A 墓碑终态同步**：
  - 支持离线/在线 `done_read_only_archive` 轻量归档（脱敏源机绝对路径，不建工作树、不检 `baseRef`，落入 `trash` 直接复用 Done 只读工作台）；
  - B 上已认领卡进入 Done 或永久删除（以及复制卡升级后发现已结案）时持久排队调用 A 侧 `taskPeerRelease.syncClaimedTaskTerminalState`（`peerRuntimeDirect("operate")`），在锁内写入 `claimedTaskTerminalState` 并将 A 侧 `released` 墓碑卡底层列移入 `trash`（严守 I4 保留原工作树与 refs），同时在 `countTasksByColumn`、`collectInProgressTaskDetailsFromBoardUsingTaskSessionFacts`、`kanban task list`（默认隐藏，新增 `--include-moved-out`）、`CardDetailView` 与 `MovedOutNotice` 中全面消除旧设备的 Review 幽灵卡。
  - **无人开页时的补发**。B 的运行时只接管已激活认领中持久化为 `pending` 的终态。首发和启动恢复立即尝试，通信失败后按 1、2、4、8、16、30 分钟退避，每轮向下随机浮动最多 10%，封顶后持续尝试。每轮从配对记录解析当前有效端点，未配对时只复查本机配对。终态重试不主动探测备用地址。如果仅备用地址可用，需等既有路由机制切换或当前地址恢复。观察到来源重新可达可提前唤醒。同一版本共用在途请求，永久删除可越过在途 Done。复制认领的租约和对账节奏不变。
  - B 持续运行且无唤醒事件时，从上一次失败完成到下轮尝试最多约 30 分钟，另计能力预检和请求耗时。休眠可能延长等待。拒绝访问、归属不符、来源找不到记录或不支持协议时停止周期重试，问题解决后可用 `kanban task claim-sync-tombstones` 手动追补。
  - 卡片保存到终态入队之间若进程退出，不能保证自动找回。手动追补没有终态记录的历史卡时只补同一认领、同一代次且仍在 Done 的卡。迁移也可能导致原项目缺卡，因此手动追补和复制卡升级都不凭缺卡推断永久删除。重开后的新结案按结案时间区分，旧 Done 回执不会覆盖新结案或永久删除。
