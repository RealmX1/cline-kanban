# 跨实例认领：把任务连同执行权迁到另一台实例

来访实例 B 把已配对的所属实例 A 上的任务认领到本机：卡片、工作树（含未提交改动）与执行权迁到 B，接着在 B 上做。任务 `ad16b`，方案与用户决定见任务卡；跨实例访问的基础（配对、三档权限、对端入口、来访记录）见 `docs/peer-kanban-instance-access-and-unified-board.md`。

本文描述现行机制。当前完成到 M1（单卡核心）；原生会话续接（M2）、附属存储（M3）、界面（M4）、批量（M5）尚未落地，见文末「边界」。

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
- **B 本机接口 `peerTaskClaim.*`：** `preview`、`start`、`getStatus`、`discard`、`copyAsIndependentTask`。不在对端分类表里，来访实例调用一律被拒。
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

- 阶段：preparing → awaiting_source_freeze → material_fetched → materialized → commit_sent → active；或者 discarded、failed、copied_as_independent_task。
- **第一次发送之前**先落盘 claimId 与预留的本机任务号。任务号优先沿用 A 的；全局任务身份登记簿里已被占用时另行分配。
- **托管者。** 作业由 runtime 进程实例托管，共享数据根的两个进程不会同时驱动同一条认领。托管者看起来还活着（含刚崩溃、心跳还在宽限期内）时，过一段时间再来接管。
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
- **B 在 commit 之后观察到 401，或 A 找不到这次认领：** 保持待接续，不删本机物化（A 的取消对找不到的记录返回 `not_found`，不是 `aborted`）；重新配对后经对账找回完成。来源永久不可用时只能「复制为独立新任务」，须本机用户授权。复制出来的卡带上 `copied_from_peer_instance_without_release_evidence` 标记。
- **激活时找不到本机卡：** 不宣布激活成功，材料保留在本机，也不让 A 清理副本，记明需要人工处理。

## 材料

- **Git**（`src/workspace/git-working-state-transfer.ts`）
  - **A 冻结时：** 生成三个提交：H 是 HEAD；I 是 index 树的提交；W 是工作树提交，以 index 树为种子，所以「已暂存但被忽略」的文件也保留。三者写进 `refs/kanban/task-peer-releases/<claimId>/<taskId>/…`，用 bundle 交付，B 报来的 have 会被省掉。
  - **B 回放：** 先 `bundle verify`，再带 `transfer.fsckObjects` 拉进 `refs/kanban/task-peer-claims/…`。物化是 `ensureTaskWorktreeIfDoesntExist` 的第三个来源分支，只在 awaiting_source_release 阶段生效：`worktree add --detach H`，再把工作树设成 W、index 设成 I。B 不需要认得 A 的 baseRef（A 常从本机没有的本地分支起步）。
  - **回读：** 两侧用同一个函数判定：HEAD、index 树、以 W 为临时 index 时的 `diff-files` 与未跟踪文件。
  - **预检阻塞项：** unmerged、进行中的 merge／rebase、gitlink、filter 属性、intent-to-add、skip-worktree、sparse、shallow、体量超限（按 B 已有的提交算增量）。卡片级还有：没有工作树、后台命令还在执行、排队投递未结清、待答问题、交接或结案进行中。stash、upstream、被忽略的文件只提示、不迁移。
  - **分支：** A 的 HEAD 在命名分支上、B 没有同名分支时才在 B 建分支；分支名按不可信输入处理（`check-ref-format`、`--end-of-options`），新建的分支记进认领记录，丢弃时删掉。
  - **清理：** 丢弃时只删确认属于本次认领的工作树（本机卡就是那张，或工作树 HEAD 就是来源 HEAD）；删除失败则重试，不写成已丢弃。
- **卡片。** 按白名单字段迁移。路径、会话绑定、结案与交接记录、外部工作流、种子会话等本机专属字段都不带。权限档位只收紧、不放宽：比 B 的默认档（由 `agentAutonomousModeEnabled` 推出）宽时收紧到默认档，除非 B 端用户明确授权保留。
- **创始来源与迁移来历是两维。** B 上的建卡事件由系统组件写入，不带 `onBehalfOfInitiatingWorkUnit`，所以不会把发起认领的人记成创建者。发起人只记在 `claimInitiator` 里，作为迁移来历。

## CLI

```bash
kanban instance settings --releases-tasks true            # 在 A 上开启
kanban task claim --from-instance <A> --from-project <A 上的 workspaceId> --task-id <id> \
  [--target-project-path <B 上已登记的项目>] [--busy-strategy wait_until_ready|interrupt] [--wait-seconds N] \
  [--keep-source-agent-permission-mode --authorization-user-quote … --authorization-source-reference …]
kanban task claim-status [--claim-id <id>]
kanban task claim-discard --claim-id <id>
kanban task claim-copy-as-independent --claim-id <id> --authorization-user-quote … --authorization-source-reference …
kanban task release-cancel --claim-id <id> [--project-path <A 上的项目>]   # 在 A 上取消进行中的迁出
```

- 来源用 `--from-instance`／`--from-project`，不用任务命令的全局 `--instance`：全局 `--instance` 的意思是「把命令转给那台实例执行」，含义相反。
- 不需要幂等键：B 按来源任务身份去重，原样重跑同一条命令拿到的就是那条进行中的认领。代次在预检时自动绑定。
- 目标项目必须已经在本机登记；没有登记时给出显式登记或克隆的提示，不隐式登记。省略 `--target-project-path` 时只在唯一一个按 origin URL 匹配到的候选时自动选；只按目录名匹配到的可能是无关仓库，必须显式指定。
- `--from-project` 也接受统一看板上的限定形式 `<实例>~<workspaceId>`。`ok` 只在没有被拒、也没有以失败或丢弃结束的认领时为 true。

## 边界（尚未落地）

- **原生会话续接（M2）。** 现在 B 卡上的会话从头开始，A 上的原生转录、会话摘要（进展、阶段目标）与侧会话元数据都不迁移（A 的墓碑卡上仍保留），随 M2 一起迁。激活后启动的会话会按原 prompt 在已推进的工作树上从头做，所以 M2 之前不宜给真实任务使用。M2 先用真机探针测路径不同时 Claude 与 Codex 的续接，再接入 Claude、Codex（按结构指纹判兼容）与 OMP。
- **没有工作树的卡（M5）。** 现在只迁有工作树的任务；从未启动的 Backlog 卡在预检时就报 `task_worktree_missing`。「只迁卡片、到 B 上再建工作树」随批量与整项目迁移一起做。
- **附属存储（M3）。** prompts、可视化、findings、PDV 定义、commit provenance、关系与创始来源。关系与创始来源沿用任务 `10d58` 定义的「另一台设备上的任务」引用格式与投影版本安排；它们的采集与还原都是尽力而为，失败只记为「未记录」，不拦认领。
- **界面（M4）。** 认领对话框、迁出横幅与取消、「已迁出」分组与筛选、来源徽标。
- **批量与整项目（M5）。** 协议已经按批量设计（入参是列表），共享 bundle 与并发下载还没做。
- **Git 的已知缺口。** bundle 抓取时 fsck 是否生效还没有测试；两端的换行或编码配置（`core.autocrlf`、`eol`／`text`／`working-tree-encoding` 属性）不同时，树一致不保证磁盘字节一致。
