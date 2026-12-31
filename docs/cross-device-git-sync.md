# 跨设备 Git 同步与 Remote-first 主线

运行时和 CLI 实现在 `src/cross-device-sync/` 与 `src/commands/cross-device-sync.ts`。旧版外部技能独立发布，不能假定具备本协议。

## Remote-first v1（默认关闭）

Remote-first（旧称 Public-first）以 **origin/main** 为任务基线和交回依据。origin 可以是公开仓，也可以是私有仓。启用不会更改仓库可见性或授予推送权限。私有 origin 同样要检查目标身份、全部新增历史、作者、内容和授权。若 origin 公开，推送会让任何人都能读取这些历史。另设私有集成线并单独发布公开版本的方案见 [Private-first](research/private-first-integration.md)。

首次启用前先执行[切换核对](research/remote-first-git-baseline-and-existing-task-compatibility.md)。每台设备单独核对 origin 的读取、推送地址和授权。仓内命令仅处理单一 origin/main。先停用旧发布开关，排空并停用旧客户端、外部同步技能和在途写入，完成历史核查与单独授权。外部技能适配时，单向吸收只调用 absorb，交回走 prepare 和 publish。不得回退到旧本机交回或推送任务分支到主线远端。

在项目目录下使用以下命令。第一行只查看，第二行仅在满足上述切换条件后执行。版本和地址指纹写入仓库本地 `kanban.crossDeviceSync.publicFirst`。远端改名、更换 URL 或添加额外推送地址须暂停并重新核对。

```sh
kanban cross-device-sync remote-first
kanban cross-device-sync remote-first --enable-v1 <fingerprint> --legacy-writers-stopped
```

新建工作树从本次刷新固定的 SHA 检出，专用引用 `refs/kanban-public-first/<指纹>/origin/main` 只接受快进。离线或关闭自动刷新时使用这个缓存并告警，无缓存则暂停。普通 Git fetch 不更新这份证据。卡片仍声明 main，历史归属和账本按有效引用区分。列车及部署核实远端是否已接收候选。保留 Current checkout，人工 main 提交需从单独任务工作树复核。

### 已启用项目与新旧客户端

已有 v1 项目直接沿用原配置和在途操作，无须重新启用、复制引用或重做授权。候选、目标或基线变化时仍须重新核验。旧版 CLI 可继续使用 `public-first`。新版把它作为 `remote-first` 的别名，两者共用启用检查，返回相同的 `fingerprint`、`protocol` 和 `publicRef`。未启用时 `publicRef` 为 null，查询不会开启协议。已启用时，查询也会比对绑定指纹。若地址变化，两个入口均报错。先停写，复核 origin 的读写地址和重写规则，误改则恢复已批准的地址。确需更换目标时按首次切换条件重新核对，勿用新指纹覆盖旧记录。

| 入口或数据 | v1 兼容规则 |
| --- | --- |
| 项目开关 | 只认本仓唯一的 `publicFirst=v1:<64 位小写十六进制地址指纹>`。未设置时沿用原基线策略。空值、重复、未知版本或额外空白均暂停。不要手填 `remoteFirst` 或 `remote-first`，新版无论它单独存在还是与旧键同存都拒绝，旧技能看不到它，可能误走本地交回。出现异常先停写，核对旧键、目标和待发布记录，勿删旧键重启。 |
| 主线远端 | `setup --main-remote` 和旧参数 `--public-remote` 都只写 `publicRemote`，同值合并一次，异值在写入前拒绝。该选项不启用 v1。不要手填 `mainRemote` 或 `main-remote`。解析本仓 main 协议时发现这两种键也会暂停。 |
| 任务和缓存 | 逻辑分支仍为 main。原专用引用继续绑定地址、离线缓存、归属和列车证据。保留 `refs/kanban-pending/` 和 `refs/kanban-cancelled/`，引用摘要、工作树身份和签名输入不变。主线接收通告沿用 `kanban-public-main-notices.json`。 |
| 技能和在途交回 | 支持 v1 的 `base-branch-sync` 仍读旧键和专用引用，复用 `publicProtocol`、`publicIntent`、`sync-task` 与 `handback-validation` 的原有字段和证据。恢复时先核实远端是否已包含候选，已接收则只对账。未适配 v1 的旧写入者仍须停用。 |

### 在任务工作树中交回

只允许从独立任务工作树发起。**所有启用 Remote-first 的项目都默认在通过授权和验证后直接推送到 origin/main，无需额外点击。** 已经显式配置弹窗或独立签名时维持原选择。推送后所有能读这个仓库的人都能看到代码、提交说明和作者信息。拉取、开新任务、单向吸收和各设备部署均不触发这次确认。生产分支、Release 和打标签另行处理。

远端确认已包含新提交后，在本机 Git 共享目录按仓库保留最近三条主线接收通告，只含提交 SHA 和时间，向看板及在线配对设备同步。推送前先经绑定的运行实例核对任务和工作树。断线后重新准备时若远端已包含本任务未结候选，可补记通告。铃铛中展示最近三项，不增加待办、不发起确认或交棒。重复核对同一提交不会再次发布通告。实时刷新失败时返回 `refresh_pending`，下次项目列表刷新仍可读取。本机通告写入失败时返回 `unconfirmed`。两种情况都以 Git 核验结果为准，无需重推。推送成功不代表某台设备已经部署。

任务登记过依据的决定、而决定之后变了且任务还没答复时，`prepare` 和 `publish` 会拒绝并给出答复命令；没登记过依据的任务不受影响 → [原话与决定](./user-utterances-and-decision-ledger.md)。

### 存量命中何时可复用

修改已有文件时，远端已有的示例凭据不应每次都拦。凭据的真实值可能写在命中行之外，例如续行、拼接或外层多行字符串，所以检查不判断它在哪里结束，只看命中处附近有没有改动。

- **附近的范围**：命中行前后至少各 10 行。命中所在的连续非空行再长也整段算入。范围内有增、删、改就拦截，与固定远端基线完全一致才复用。连同附近内容一起复制，也算新增。
- **为什么是 10 行**：用仓库现有源码量过，除一处外，命中所在的完整语句都落在同一段连续非空行里，那一处伸出 8 行。取 10 留出余量，再加大只会增加误拦。
- **本机路径例外**：只要求命中行原样保留、次数不增。这类值通常都在行内，又大量存在于既有测试和文档。
- **绝不复用**：私钥头、高危令牌前缀、私有仓地址、二进制，以及一处命中本身就跨行的写法。

诊断里的 `preexistingOnBase` 为 true，只表示命中行或片段在基线里出现过。修改过的文件里即使只有基线已有的高危令牌前缀，仍须清除。暂存预检和提交链检查会优先列出该文件的高危命中，再列出其他未获豁免的命中，合计至多 20 条。

测试文件也可能误放真实凭据。目录、变量名和注释里的 mock 或 fake 都不能证明值无效。测试脱敏时使用纯占位字符，在用例运行时生成样例，并同时断言保留了脱敏标记、移除了样例值。下面的写法会在测试执行时构造请求头。

```ts
const sample = "x".repeat(24);
const header = `Bearer ${sample}`;
```

不要把真实凭据拆开写进源码。若环境禁用了 Git hooks，提交前在任务目录运行 `kanban cross-device-sync check-publication --staged`，提交后、发起交回前再运行 `kanban cross-device-sync check-publication` 核对完整提交链。追加删除提交无法清除历史命中。

这样做的取舍：

- **会少拦的**：文件里已有存量命中，而新改动隔着空行且在 10 行以外。旧规则会拦下这类文件的任何改动，现在只检查新改动自己。拼接的另一半若离得这么远，又不命中任何规则，就拦不住。
- **本机路径写成两段拼接**：只改后一段时拦不住。
- **会多拦的**：整个文件没有空行时（例如 lock 文件），只要含有邮箱或凭据命中，任何改动都会拦。
- **函数调用赋值**：`const token = 函数(…);` 只有实参全是标识符或成员访问，并在本行以分号结束时，才不算命中。`randomBytes(32).toString("hex")` 这类带字面量的写法会拦，可改用不含关键词的变量名。

### 选择网页确认时，哪个页面会弹窗

1. 显式设置 prompt 后，本机看板网页和已获得代用户操作权限（act_as_user）的配对看板都能从顶部铃铛处理请求。手机浏览器也可以操作。请求始终由准备推送的设备核对。
2. 只有**最近操作的前台页面**有机会自动弹窗。页面须可见、有焦点，并在最近 5 分钟发生过真实点击、触摸、键盘输入或滚轮操作。刷新数据和单纯获得焦点不算操作。参选时仅随待办查询发送距上次操作的时间间隔和本次页面加载的随机标识，不发送输入内容。
3. 首个符合条件的查询到达后，所属实例等 5 秒收集其他设备的查询，排除已知断线的请求。按接收时刻减去操作间隔估算最近一次操作，相同时先到者优先。网络延迟可能影响排序，超过 5 秒才到达的页面只显示置顶通知。每项请求最多选一个页面，重读不会重复弹窗。无页面符合条件、获选页失焦或请求已发出超过 60 秒时，保留置顶通知。回到前台不会补弹。
4. 弹窗列出设备、任务、仓库、区间、总提交数和最近至多 100 个提交的标题与作者。60 秒未处理、页面转入后台或点击「稍后处理」时自动弹窗收起。其他页面保留同一条置顶通知。手动打开后可慢慢核对。普通通知的全部已读和清空操作都不会处理该请求。
5. 任一端决定后，其他页面不能再次决定。发送期间锁定当前请求，列表变化时不会自动换成另一笔推送。拒绝、连接中断、重启或等待超时后仍保留 Git 候选，可以重新准备。

分批升级期间，若发起推送的实例仍运行上一版网页确认服务，新版页面只显示置顶通知。未刷新的旧版页面仍可能同时弹窗。各机升级后请刷新看板，确保使用相同的选页规则。

### 项目确认配置与命令

每台设备在项目主仓配置确认方式。仅采用该仓本地配置。以下选项三选一，工作 Agent 不得为完成某次推送自行切换。配置错误或重复时停止交回。已配独立公钥时，不能直接用 prompt 或 none 覆盖验签。仓库配置及拥有配置写权限的进程属于信任边界。需要独立权限隔离时还须在托管端控制写入，不能依赖本机配置抵御同一账户下的任意命令。

| 命令 | 生效行为 |
| --- | --- |
| `git config --local kanban.crossDeviceSync.publicationApproval prompt` | 看板弹窗，只批准本次仓库、起点与候选范围 |
| `git config --local kanban.crossDeviceSync.publicationApproval none` | 免签且免弹窗。未配置模式和发布公钥时的默认值。仍须通过授权流程、候选验证、内容扫描与快进核验 |
| `git config --local kanban.crossDeviceSync.publicationApproval signature` | 独立发布者签名。已配置发布公钥且未选模式的项目沿用此行为 |

```sh
kanban cross-device-sync sync-task absorb
kanban cross-device-sync sync-task prepare
kanban cross-device-sync sync-task publish --validated <candidate> --expected-approval-mode <approvalMode>
```

1. absorb 只吸收，保留原 SHA 和 detached 状态。Git 不能无损快进工作树或存在合并冲突时手动处理，再重试。
2. prepare 先在对象库构建合并候选并扫描，通过后再前移工作树 HEAD，列出区间、提交和确认摘要；扫描拦截时不污染 HEAD，并只返回不含敏感正文的结构化定位元数据（提交、路径、行号与规则类别）。扫描涵盖中间提交、路径、内容、作者及提交者，无法读取、二进制、私有地址和非公开邮箱等均会拦截。只接受 GitHub noreply 或保留的示例邮箱。固定远端基线中同路径、同模式的相同文本文件可复用。修改已有文件时按上文「存量命中何时可复用」处理。内部路径可以删除，不能新增或修改。未推送提交里新增后再删，仍会在新增的那笔提交上拦下。本地提交前可用 `kanban cross-device-sync check-publication --staged`（或自动触发的 pre-commit 钩子）离线预检暂存区与 `user.email`。规则有误报与漏报可能，须人工审阅完整范围。
3. 仅在 prompt 模式下，在网页核对目标、区间和验证结果。等待确认时不占用主线锁。人工终端请从已登记的任务工作树或其子目录执行，工作树外的 `--repo` 不能替代发起目录的归属核验。需要长时间等待时，使用能够持续运行的前台或受管后台执行。CLI 自身默认最多等待 24 小时，外层命令超时可提前终止。CLI 失联时会清除请求，运行实例重启后需要重新发起。网页确认只表示决定已交付，最终结果以 CLI 核实的远端包含关系为准。免签模式无需这一步。签名模式需管理员以 `git config --local kanban.crossDeviceSync.publisherKey "$(cat publisher-public.pem)"` 设置 EC 或 RSA 公钥（SPKI PEM），发布命令增加 `--approve-publication <signature>`。由工作 Agent 无法访问私钥的独立发布者核对后签名。approval 为 `kanban-publication-v1`、已绑定的完整远端引用、base、candidate 四行以 LF 连接、无末尾换行的 SHA-256 小写十六进制摘要。签名方应独立重算并比对。对这 64 个 ASCII 字符签名，例如在隔离签名环境执行 `printf %s "$approval" | openssl dgst -sha256 -sign publisher-private.pem | openssl base64 -A`。只把输出的签名交给调用者。
4. publish 核对已验证的 candidate 和项目确认方式。命令重新检查历史、工作树和目标，证明是快进后以预期旧值为条件只更新 main。远端抢先前进时重新 prepare 并验证，不能复用旧摘要。
5. 断网时检查 outcome。pending 表示本机 `refs/kanban-pending/` 引用保护候选，保留工作树。重启后在原工作树重新 prepare，若远端已包含提交则直接确认 integrated。若决定不发布或已改写提交，执行 `kanban cross-device-sync sync-task cancel --candidate <完整旧 SHA>`。取消会归档原引用以保留对象。进程意外退出后若仍有本机锁，先核对持有者和在途操作。

本模式下独立 main 工作树的手动 Commit 只在任务中提交并准备交回，Open PR 和裸 Push 暂停。看板无法阻止外部 shell 使用已有凭据，必须在服务端限制写权限、强推和删除。回退前停止写入、确认没有待发布项和分叉且本机包含远端，再逐机移除协议配置。下文有关旧技能和本地回退的说明仅适用于未启用本模式的项目。

### 并行交回和测试列车

启用 v1 后任务仍声明逻辑分支 `main`。新旧任务调用同一套个人技能。交回用 `base-branch-sync`，只吸收用 `absorb-from-base-branch`。旧会话若曾读过旧说明，先重读已安装的技能并核对绑定 CLI。原工作树、未提交修改和历史操作均保留。在途的旧协议操作需先对账，不能改用手工写本机主线。

同机同仓对主线操作分段加锁。准备时抓取和整合，发布时复核、推送和回读，成功后再单独尝试追平本机。测试和等待网页确认时释放主线锁。发布首次取锁最多等 10 秒，网页确认后再次取锁最多等 60 秒。拿锁后重新核对远端基线、候选和发布条件，超时则保留候选。准备、吸收和取消遇锁仍立即返回。本次同步仍独占自己的任务工作树。不同设备不共享排队锁，各自验证提交。若别的设备先推进了远端，后到者保留候选并重新核对起点。

交回前在已准备的任务中使用 `npm run sync:plan-validation -- --base-ref main --json` 核对验证路线。此处保留逻辑名才能匹配本机的列车配置，规划器通过专用引用读取已核验的远端 SHA。普通任务通过相关检查和适用的契约测试后可交回，列车在满足准入条件时合批验证。列车不可用、红灯未恢复、改动影响测试基础设施等情况可能要求提前跑全量。可选的重型验证名额只限制同机并发，独立于主线锁。详见[测试列车与验收收据](mainline-test-train-and-resource-gated-testing.md)。

### 推送后各机如何更新

远端主线接收后，各机可以各自快进。部署与 Git 交回分开验收。已授权的设备上，由 Agent 核实候选与本机状态后启动标准自动执行器。部署前逐项核对可复用的验证证据，缺少的类型检查、lint、核心运行时、协议集成和 Web 检查由本机补跑。还需验证依赖、打包版本的浏览器行为、会话交接与实际运行状态。完整运行时回归按部署配置在上线前或后台执行，可复用有效的整树收据。不能将一次远端推送、其他机器通过测试或相同的版本号视为所有设备部署成功。见[本机部署与验证](local-redeployment-standard-entry-and-offline-recovery.md)。

## 两种工作方式的背景

未开启 Remote-first 的项目，旧式 base branch sync 只合进本设备的 local main。多台设备之间要靠手动 push/fetch 才能拿到彼此的提交，main 因此可能不一致。不改走 PR 工作流；改成三条分开的线：

| 线 | 在哪里 | 何时推进 | 用途 |
| --- | --- | --- | --- |
| 集成线 `main` | origin | handback 落地时先条件推送，成功后才算落地 | 新 task 的默认基线 |
| 绿水位 | 私有伴生仓 `refs/kanban-coordination/<base>/green/<platform>` | 测试列车在该平台判绿，且提交已进入远端 main | 跨设备可见的验证状态 |
| deploy-ready | 私有伴生仓 `refs/kanban-coordination/<base>/deploy-ready` | 各必需平台对同一提交出具完整证明 | 各设备跟进部署的信号（与 prod 无关） |

这一思路与 Cursor 2026 年初的长程多 agent 实验一致：大家直接写同一个共享分支，接受一个小而稳定的错误率，另外维护一个「绿」分支兜底。

## 两个远端的分工

**每类数据只有一个权威远端**。本仓使用公开 fork 作为 origin，内部数据放进独立的私有伴生仓。即便项目的 origin 本身私有，协调仓仍须与主线仓分离。

| 数据 | 权威远端 |
| --- | --- |
| `main` | origin |
| 绿水位、条件采纳、deploy-ready、红灯认领（`refs/kanban-coordination/*`） | 私有伴生仓 |
| 部署影响声明 `refs/notes/kanban/deploy-impact`、判绿证明 `refs/notes/kanban/green-attestations` | 私有伴生仓 |
| 失败记录 issue | 私有伴生仓的 GitHub Issues（认领里只存链接，以后换 Linear 成本很低） |
| task 分支、WIP 备份 | 私有伴生仓 `refs/backups/<设备>/*`，**不推送到 origin** |

- 协调仓的所有读取地址和推送地址须指向同一个已核验的 GitHub 私有仓，或同一本机路径，并与主线仓分离。访问前通过 `git-private-backup-mirror.ts` 核对私有可见性。推送时重新核对，直接使用已固定的地址，遇到二次地址重写、目标切换或无法确认私有时停止。开失败记录 issue 仅使用已核验的私有 GitHub 仓。允许 Git 通过 pushInsteadOf 将 HTTPS 推送改为同一私仓的 SSH 地址，该规则只作用于推送。并行读取同一地址时可共用尚未结束的可见性检查，写入始终单独核验。
- 协调仓只承载协调数据。绿水位只发布已进入远端 main 的提交（v1 读专用引用，其他项目读本机远端跟踪引用），deploy-ready 指向远端 main 之外的提交时不跟进。
- 协调仓不可达或门禁拒绝时，结果按「未知」处理：认领状态未知时，仅暂停相关自动派修，认领恢复后复查；deploy-ready 未知时，不派发跟进部署。
- 外部贡献者的 PR 直接合进主线仓的 main，各设备经定时 ff-only 拉取拿到。

## 配置（按仓库，存于本机 git config）

下列常规配置键在 `kanban.crossDeviceSync.*` 下，用 `kanban cross-device-sync setup` 写入。协议键异常时仍可用 `setup --auto-refresh false --auto-deploy false` 关停自动行为。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `publicRemote` | `origin` | 主线远端，对应 `--main-remote`，v1 仅接受 origin |
| `coordinationRemote` | 无 | 私有伴生仓的远端名；setup 时 fail-closed 核验私有 |
| `autoRefresh` | `true` | runtime 是否自动 ff-only 拉取 |
| `publishBaseOnLanding` | `false` | 旧技能落地时是否先条件推送主线远端，启用 Remote-first 前须关闭 |
| `autoDeploy` / `autoDeployAuthorizationQuote` | `false` / 无 | deploy-ready 前进后是否派发「跟进部署」agent 任务；开启时必须登记用户授权原话 |
| `deployReadyPlatforms` | darwin-arm64-node22 | 发布必需平台，逗号分隔，独立于设备配对。写法无效时暂停 |
| `requiredValidationEnvironments` | 空 | 额外固定必需环境，逗号分隔，每项为平台键、根环境 SHA256 和 Web 环境 SHA256，以冒号分隔 |
| `preferredValidationDevice` | 空 | 验收后指定首选实例 ID。未配置时合格设备竞争 |
| `autoDeployIntervalMinutes` | 1440 | 每台设备每仓库两次普通自动跟进启动之间的最少分钟数 |

`setup --coordination-remote` 还会把部署影响 notes 加进 `notes.rewriteRef`，让 rebase/amend 带走声明；`setup --auto-deploy false` 会同时撤销登记的授权原话。

迁移到 Node 26 时，先记录原配置，逐机验证相同补丁版本和原生依赖。待新平台取得同一提交的严格绿证后，协调所有发布端与消费端显式设置 `deployReadyPlatforms=darwin-arm64-node26`。同时列出两个平台要求两者都通过。列车可能先于服务部署加载主仓源码，所以未设置或留空时仍要求 Node 22。回退时恢复原配置，保留历史绿灯。

每台设备各自配置。主仓添加私有远端的命令：

```sh
git -C <主仓> remote add kanban-private https://github.com/<owner>/<repo>-private.git
kanban cross-device-sync setup --repo <主仓> --coordination-remote kanban-private
```

## 拉取

- **ff-only 拉取**（`refresh.ts`）：只做三种安全推进。
  - 本地与远端相同，或本地领先：不改动。
  - 本地是远端的祖先：快进。分支已被检出时，核对暂存区、工作区和快进区间。只保留与快进路径互不重叠的本地改动。进行中的 Git 操作、路径或父子目录冲突、索引状态无法确认，以及会被覆盖的未跟踪或忽略文件都会阻止快进。分支没被任何工作树检出时用 `update-ref` CAS。任一工作树正在 rebase 该 base 时一律跳过。
  - 分叉：只报告，交给 base-branch-sync 吸收。
- **写入时机**：写入只在与 skill 共用的 base ref 锁内进行。锁是 git common dir 下的 atomic mkdir，runtime 只做非阻塞尝试，绝不等待、绝不偷锁。skill 独立备用路线接管时也跳过。
- **何时拉**：
  - runtime 每 5 分钟对已登记项目串行拉一轮（同一 git common dir 只拉一次），同步协调 ref 与两份 notes，并补推本机列车记录的绿水位（判绿当时私有仓不可达、或提交还没进入远端 main 的情况）；
  - 新建任务工作树前（确认工作树还不存在后、在 setup 锁外）先拉一次，并在后台取回协调 ref（网络超时 8 秒，失败不阻塞）。
  - 跳过、分叉、需要补装依赖、协调同步失败、派发失败等状况写进 runtime 告警日志；同一状况连续出现只告警一次。
  - 测试进程默认用 `KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED=1` 关闭自动拉取。
- **依赖清单**：快进区间里的依赖清单变化会写进结果（`changedDependencyManifestPaths`），供排查快进历史。实际补装按本机安装状态决定。

### 主仓依赖核对

启用自动跟进的看板主仓每轮都核对根目录与 `web-ui`，即使远端没有新提交或拉取失败也会检查。仅处理本机部署登记与加载入口均匹配的仓库。隔离 HOME、隔离工作监控目录、开发、测试和 dogfood 实例不执行。其他项目和 `packages/desktop` 仍由合入方维护。

默认开启补装。要只保留检查和提醒，可在主仓执行 `git config --local kanban.crossDeviceSync.autoInstallDependencies false`。设置为 true 恢复。关闭跨设备自动跟进也会停止这项检查。

- 各目录独立比对锁文件、隐藏安装记录及包目录，沿用列车预检的可选包判据。只有检出 main、清单和锁文件与 HEAD 相同且目录安全，才执行增量 `npm install --ignore-scripts --no-save --no-audit --no-fund --no-global --include=dev`。核对范围包括作用域、嵌套模块和入口，正常指向本项目模块内部的 npm 入口软链可以保留。
- 维护期间持有主线协作锁、部署发布锁、列车双槽及宿主依赖写票。测试和构建持读票，安装持写票，先登记再检查冲突。忙时留到下一轮。外部直接调用 npm 无法参加互斥，进程检查只能识别已启动的安装。手工操作请先检查授权、分支、软链和占用，再用 `node scripts/use-dependencies.mjs write npm install` 或 `node scripts/use-dependencies.mjs write npm --prefix web-ui install`。
- 构建 external 中的原生包、Git 来源、安装脚本、来源不明或软链有风险时交工作监控。Git 同版本换提交且隐藏记录已更新时，预检无法识别包内容落后。人工处理先将旧包与对应 `.bin` 入口移到工作树外备份，增量安装后核对锁文件字节、包内容、执行权限并复测，失败还原。
- 装后逐字节核对锁文件、复跑差异检查，并比较运行时原生包文件快照。失败可能留下部分已写文件，不自动回滚或循环重装。Git 公共目录下 `kanban-dependency-install-*.json` 记录失败指纹和残留包名。核对工作区和已装内容后手工修复，安装状态恢复后自动消警。

### 列车环境持续阻塞时的处置

维护流程按列车实际平台读取监督记录。预检只保留宿主工具、依赖、原生模块加载和协调故障的类别。快进受阻时先核对本地和远端的提交差异。普通依赖等待空闲补装，补齐后由原触发器复验。不同 Node 主版本分别观察，不能用运行时版本替代列车的 ABI 证明。

本仓测试策略中的 `environmentRemediation` 开启后，主仓自动跟进、列车和派修开关均开启时才允许环境派单。当前目标同一快照连续三次环境预检受阻，或控制器持续不可用满 30 分钟且最近 15 分钟内仍有观察时，交给本机 Agent 核对。保留工作监控提醒。停用该策略不会改变质量红灯派修和部署资格。

- 每个 Git 公共目录单独保存 `kanban-train-environment.json`。同仓只保留一张未结案处置卡。先预览、登记意图，再创建并核对归属。已停止、搁置、迁出及已发起的任务不自动重启。未确认建卡结果时只查原件，确定未创建时按派修策略冷却补派。
- 处置卡仅处理已授权的本地安全操作。遇到文件冲突、原生模块切换或系统服务异常时保留现场，提供可核实的证据。部署由独立的跟进流程核对授权、实际前驱、严格验证证据和会话保全。

## 协调 ref 的写入

- 所有写入都是对单个 ref 的 compare-and-swap（`--force-with-lease=<ref>:<预期旧值>`），最多重试三轮。
- 服务端并发写同一 ref 时的锁冲突（`reference already exists`、`cannot lock ref`）同样按 CAS 落败处理，重读后再试。
- 绿水位与 deploy-ready **只单调推进**：新值必须是远端当前值的后代；祖先不回退，分叉不覆盖。
- 红灯认领：
  - ref 指向一个认领提交，树里只有 `claim.json`，父提交是上一任认领。
  - 他人持有且仍在租约内（默认 2 小时）时不可认领；租约过期或已解决后可以接管。
  - 认领按平台区分：ref 为 `red-claims/<platform>/<redSha>`，只有同一平台判绿覆盖了红提交（红提交是新绿水位的祖先）才标为已解决。
  - 本机已持有时再次认领会续租；只有持有者能写回 issue 链接。
- 测试列车：
  - 配置私仓后，完整列车先在 `refs/kanban-coordination/<base>/train/<platform>/<environment>` 取得 15 分钟执行租约，每两分钟续约。指定首选实例后，其他设备先预留十分钟，覆盖一次巡检和防抖窗口。争用落败后等待巡检，租约到期可接管。断网或无法确认私有性时暂停。结论以同一引用条件写入，丢失代次的旧执行只保留运行记录。
  - `train:status` 展示本机与最近拉取的各环境差异，含 Node、ABI、根与 Web 锁文件及安装元数据、SQLite 原生模块、Playwright 浏览器清单与策略。只共享版本和摘要。执行记录保留每个环境最近 64 个目标的结果供快速核验，较早记录可沿父提交追溯。
  - 完整通过的列车写入严格证明并提名原提交。必需平台水位须一致，逐一核验该提交的树、策略、全部阶段、环境与成功执行代次。周期拉取只恢复已完成列车的原始证明和提名。无完整证明的旧水位、共同祖先、同提交在途或未解决失败均不能取得普通自动部署资格。派发和切版前复核，本机验证收据独立校验。
  - 派修复前过认领门（新建修复卡、补启已建未启动的卡、回派原任务三条路径都过）：他人持有时延后，记为 `deferred_claimed_by_other_device`，不计入重试次数（触发器写回同样保留）。认领状态未知时保持延后，不按超时放行。本机持有的认领还没有 issue 时，建卡后在私有仓开失败记录 issue。

### 跨设备复用测试结论

严格绿证和条件采纳只信任指定私仓中的写入者。设备配对仅用于看板展示，不赋予证据写入权限。授予协调仓写权限前应确认对方能按相同标准出具列车结论。不要将个人远端地址、收据本机路径、日志或凭据写入证明。

**严格绿证**　A 机把完整的列车结果另存为 `strict-train-green` 记录，和旧版判绿声明共用 green-attestations notes。证据包括基准分支、平台、运行编号、提交、树、内容清单摘要、策略文件对象 ID、根和 Web 依赖环境摘要、完整通过阶段（含生产包浏览器验收）及时间。环境摘要绑定完整 Node 版本、ABI、锁文件与实际安装元数据。若当时离线或提交尚未进入远端主线，定时补推会检查本机留存的证明与水位是否对应。仅有旧水位或旧版判绿声明时不能推导出完整证明。

B 机在发车预检或交回规划时，用一次原子 fetch 读取对应平台的 green ref 和证明到临时引用。校验远端基线归属、目标祖先关系、提交与树、策略、平台及两套实际环境。同平台、同提交有多份证明时，先按完整环境和策略筛选，再取其中最新一份。只有完全覆盖目标的证据才可免发同一趟车。祖先证据仅作为待测增量的起点。遇到本机最新真实失败时以本机事实为准。结果不写入本机绿灯槽位，不生成本地部署收据。查状态和 dry-run 只展示最近 60 秒内绑定相同地址的核验快照，正式准入须在线重新核验。核验超时、缺证或地址异常时只按本地证据判断。私有可见性探测与证据抓取分别有 10 秒进程超时，读取结束前清理临时引用。临时断网期间只读展示仍可使用有效期内的快照，确认远端撤回证明后清除快照。

**条件采纳**　独立引用为 `refs/kanban-coordination/<base>/conditional/<platform>`。每次写入以旧值为前提，提交仅含 `decision.json`，父提交保留前一结论。采纳只适用于同一目标提交、同一环境和指定的失败证据，最长 24 小时。撤销必须逐字段匹配原决定。同一提交撤销后不得重开。并发写入未成功时保留已有决定，禁止强制覆盖。读取只认私仓在线结果，断网、超时、过期或撤销立即失去采纳资格。不能据此发绿证、解除红灯认领、推进 deploy-ready 或许可发布。实际交回还须由独立仓库内的执行器完成落地前复核，联调前保持保守门禁。

## 部署影响（`deploy-impact.ts`）

| 类别 | 程序化判据 | 可被分批越过 |
| --- | --- | --- |
| `none` | 只改文档、测试、计划，或只影响静态页面的 web-ui 源码 | 是 |
| `restart-only` | 其余运行时代码 | 是 |
| `dependencies` | `package.json`、lockfile | 是 |
| `session-continuity` | `*WIRE_PROTOCOL_VERSION` 声明行变化，或 hook 协议与 CLI 入口（`src/commands/hook-events/`、`hooks.ts`、`kanban-agent-hook-cli.ts`、`cli.ts`）变化 | 否 |
| `state-migration` | `*SCHEMA_VERSION`、`*INDEX_VERSION`、`*TABLE_VERSION` 等磁盘版本常量的声明行变化 | 否 |
| `peer-protocol` | `PEER_*PROTOCOL_VERSION` 声明行或握手可选能力变化 | 否 |
| `other` | 程序不判；由 agent 声明并用文字说明 | 否 |

版本常量只认 `const NAME = …` 形式的增删行，比较语句与测试文件不算。

**版本守卫**（`test/versioned-contracts/`）：改了协议或磁盘 schema 的结构、却没升版本常量时，测试报错。

- 登记表列出每个版本常量覆盖的契约来源，可以跨多个文件，也可以是 SQLite 的建表语句。源码里出现分类器认得、但没登记的版本常量，同样报错。
- 指纹只看结构，不看注释、排版与登记为展示文案的声明；二进制编解码这类写在函数或类里的格式，要把它们显式列为根。
- 契约引用到别的文件的声明时，必须把它列为来源，或写明不跟踪的理由，否则报错。不跟踪的主要是看板与会话的公共结构（按「只增可选字段」兼容）和 agent 列表。
- 版本按数值比较，只能升；等值改写不算升版。
- 升过版本后重新登记：`node --import tsx test/versioned-contracts/record-versioned-contract-shapes.ts`。确认旧版本仍能读写、不需要升版本时，加 `--compatible <文件>#<常量名> --reason "<理由>"` 逐个登记，理由留在登记文件里供评审。

- **收尾声明**：任务收尾时用 `kanban cross-device-sync declare-impact` 声明，写进 git notes，按提交标注，可以事后追加更正。两台设备并发写时以 `cat_sort_uniq` 合并，两条都保留。notes 挂在提交 SHA 上：最后一次吸收 base 之后再声明；cherry-pick/squash 改写后须重新声明。读取时忽略不认识的字段；读不懂的声明按需要复核的 `other` 处理。
- **部署计划**：`kanban cross-device-sync deploy-plan` 沿 first-parent 链逐个落地计算有效类别。
  - 有效类别 = 声明 ∪ 分类器，只收紧不放宽。
  - 分歧（分类器有而声明没有，或反之）单列出来，用于改进分类器和收尾提示。
  - 第一个含不可越过类别的落地之前的提交是分界点。分界点包含当前部署且已有判绿证明时，保留历史分批分析结果。普通自动跟进只使用已通过严格证明检查的原目标，不能直接改用分界点。
  - CLI 会先取回两份 notes；取回失败、或终点不在主线远端 base 里时，不给可直接部署的目标，并标为需要复核。

- **用于红灯归因**（`src/mainline-test-train/triage-deploy-impact-evidence.ts`）：列车定位到首坏提交后，读取它带入的全部提交上的声明，写进归因报告旁的附属文件与修复任务。归因报告本身是各工作树共用的冻结格式，不加字段。
  - 提交 trailer 与本机记录都认不出责任任务时，用声明认定并回派。条件是：声明读全了，带入的非合并提交都有声明，且全部来自本机实例、本工作区的同一任务。
  - 其余情形（别的设备、别的项目、混有未声明提交、取不到最新声明）只作线索，不改变处置。
  - 读取时只把远端 notes 取到跟踪 ref，不改本机 notes。

### 长期离线设备

ws-b 保留配对、授权与任务归属。普通部署不向离线端索取即时确认。话题操作每次重连都检查兼容协议、实例身份、配对授权和能力声明。缺少能力的旧端无法接收话题请求。任务认领与执行权交接仍走原有围栏。

分类保留 peer-protocol 风险。旧版话题能力沿用已核验的协议增量、探测代码和旧端回归测试。其他协议变更在落地提交用 `declare-impact --category peer-protocol --peer-compatibility '<JSON>'` 附上复核证据。字段 `guardPath` 为能力探测或隔离实现，`testPath` 为相应兼容性测试，`kind` 为 `optional_capability` 或 `isolated_incompatible`。协议版本变化只能采用后者。复核者负责确认测试覆盖对应风险。程序核对证据文件存在且到候选期间内容未变化，并依赖同候选完整前验。若文件已有变化，可在当前候选提交上重新声明，将 `reviewedLandingOid` 设为复核所覆盖的原落地完整提交号。证据仅适用于这一对候选与落地。缺证时暂停派发及普通发布。自动跟进进入兼容复核时，会在 `blockedReason` 中一次列出全部缺证落地，同时由工作监控去重提醒。补齐声明后等下一轮同步重新评估，不需要重置游标。同一归属的落地、策略版本、类别与兼容证据均相同则复用已有声明，原始风险仍计入并集。

## 跟进部署（`deploy-follow.ts`）

- **派发条件**：定时拉取同步协调状态后，比较 deploy-ready 与该项目当前部署的源提交（同一仓库的多个登记目录里任一有部署记录即可）。两份 notes 本轮未同步成功时只评估不派发。
  - 有新版本，且开启了 `autoDeploy` 并登记了授权原话时，经 Kanban CLI 创建并启动一张「跟进部署」任务。
  - 以同一 git common dir 下的 `kanban-deploy-follow.json` 为设备本地记录，读取旧游标、实际部署和原卡对账。按请求 ID 在调用 CLI 前后持久化，确认 CLI 未启动时可重试。建卡结果未知时等待原卡出现，两次完整对账相隔至少两分钟仍缺失时只允许后续新目标。同一前驱的 Stop、搁置和归属变化仍受限，前驱已变化且没有在途命令的历史卡不阻塞新部署。
  - 发起普通跟进成功后滚动冷却 1440 分钟，可用 `setup --auto-deploy-interval-minutes` 调整。只保留一个更新目标。已启动的候选、前驱和授权固定，自动请求的授权来源必须为 `kanban.crossDeviceSync.autoDeployAuthorizationQuote`。人工部署独立处理。
  - 用 `kanban cross-device-sync coordination-status --offline` 查看目标、实际版本、冷却时间、阻塞原因及关联任务。启动、执行失败、暂停、切版和验收成功分别记录。执行结果取自受托部署命令，只有结果成功且实际部署匹配才能标记验收通过。
- **任务内容**：该任务由 agent 执行。
  - 先核对当前部署未变，再按固定区间（`--from <当前部署> --to <deploy-ready>`）读部署计划、按类别处理阻塞项；
  - 再按 `cline-kanban-local-deploy` skill 部署；
  - 部署后用 `kanban deployment analyze` 监控；出现不可接受的退化时用版本化回退恢复上一份已发布的构建产物，区间含 state-migration 时先恢复状态快照或询问用户，不直接切回旧版本。
- **默认关闭**：local deploy skill 规定自动投递不产生部署授权，所以这个开关必须由用户在每台设备上显式开启并登记原话；local deploy skill 只在 Prompt 中的原话与 git config 逐字一致时把它视为该跟进区间的授权。

## 不在本期

- triage 与去重 agent：复用稳定的 cache 前缀，按纪元重建。
- 经私有仓存储转发的 task 迁移：现有 peer 认领是 B→A 单向发起，冻结与围栏需要 B 能连到 A。
- Kanban 看板状态的跨设备同步。

## 随交付核对逐机配置

交回前确认新增能力是否依赖设备现场。维护 `src/cross-device-sync/configuration-requirements.ts` 的内置要求、修订、来源、检测、降级边界和验收。评审检查旧版升级、跳版及撤回。部署影响声明理由中引用要求编号和修订，存在额外阻塞才加 `other`。候选产物自带完整要求，私仓 notes 只补充来源。

### 设备加入及授权

每台设备分别确认适用角色。已有本仓唯一明确绑定的试点设备沿用原有配置，逐次核对全部实际地址、GitHub 名称和私有性。新增或自动补配前还需本机独立登记预期仓库 ID。Remote-first 只决定主线权威来源。试点要求随版本分发，适用于启用 Remote-first 且 origin 对应 GitHub RealmX1/cline-kanban 的设备。既无登记也无已有绑定时提示核对角色，暂停自动派修和未核验的私仓访问。其他项目可以显式加入，没有协调需求和远端的单机仍能派修。只要已配置协调仓，未知认领均不得超时放行。用 `kanban instance show` 核对持久实例 ID，用不带启用参数的 `kanban cross-device-sync remote-first --repo <主仓>` 核对 origin 指纹。目标机用户在主仓本地 Git 配置 `kanban.crossDeviceSync.configurationPolicy` 登记单个 JSON 值。以下为格式示意，不能照搬设备间的值。

```json
{
  "instanceId": "<本机持久实例 ID>",
  "originFingerprint": "<本机 origin 64 位摘要>",
  "coordination": {
    "remote": "<本机已存在的远端名>",
    "repositoryId": "<用户独立确认的 GitHub 仓库节点 ID>"
  },
  "requestAutoDeploy": false
}
```

- 只写 `"coordination": {}` 表示需要协调但尚待人工绑定，缺配期间暂停本机自动派修。补齐占位登记时先填写预期远端和仓库 ID，再使用 setup。显式登记中省略该字段表示不要求跨机派修。登记前独立确认目标私仓归属，逐机用 `gh repo view <owner/repo> --json nameWithOwner,id,isPrivate,visibility` 回读，拒绝猜测、复制凭据或使用他机的身份和核验结果。
- 默认只检测。用户明确批准一次补缺时才在 coordination 中增加 `repairCommit` 指定完整目标 SHA。该授权限当前实例、项目、指定私仓和部署版本。仅在已有远端验证通过时补缺失的协调键和部署影响 notes 跟随规则。既有值冲突、Git 读失败、地址异常和私有性不明时保留现场。启用绑定后原有周期协调会同步 notes 和水位，确认授权时须涵盖这一影响。
- `requestAutoDeploy` 仅表达需求。真实开关与用户原话仍由用户按本机规则单独登记，禁止代填。关闭且无需求时不适用。
- 标准部署准备时按冻结执行器可识别的规则写入只读预检结果 `configuration-preflight.json`。登记后由已部署运行时下一次周期刷新独立复查，运行入口摘要、部署 ID 和版本同时匹配才有补缺资格。关闭自动拉取时只读本地，不进行网络探测及补配。本地齐全且尚未联网核验时只提示，不新建缺口。用 `kanban cross-device-sync configuration-recheck --repo <主仓>` 显式在线核验并更新本机记录，不补配。回退后旧候选写入资格失效，保留本地配置和回执，不自动删除共享配置。确需撤回时核对最近补缺记录、授权和当前值，由负责人逐项处理。
- 本地记录按持久实例和 Git 共享目录隔离。运行时刷新会合并同仓工作树。分诊、交接在登记主仓执行。未登记或离线时看不到当前证据，记录最后时间和待复查原因，不能以缓存判当前完成。

### 例外移交与复查

1. 目标机执行 `kanban cross-device-sync configuration-status --repo <主仓>` 查看状态、部署、原因、最近补缺和未结缺口。可用 `--all-projects` 汇总本机登记项目，`--probe` 显式在线只读核对，不改持久状态。只有 verified 表示该项现场通过。pending 需要处理，unreachable 需要重查，已验证设备连续两次不可达转入待办，not_applicable 需要有适用性依据。写权限在真实操作前另行核验。
2. 原任务可以自行跟进。需要目标机接手时先核对已有卡和当前授权。仅经授权在目标机用 `kanban cross-device-sync configuration-triage --repo <主仓> --requirement coordination --key <gap.key>` 复用本机分诊。可能创建 Backlog，不启动 Agent。相同缺口仅重试原请求，结果未知时不要换键。跨实例沿用已有任务消息和身份核对，不能同时从多台设备发起建卡。
3. 接手方确认承担责任后用 `kanban cross-device-sync configuration-accept --repo <主仓> --requirement coordination --key <gap.key> --owner <负责人或完整卡引用> --evidence <承接凭据引用> --next-check <复查条件>` 留下回执。自动部署项使用 autoDeploy。只存脱敏引用。承接既不增加权限也不改变核验状态。离线时由已经确认承接的维护任务保存目标、要求和上线复查条件，恢复后核对同一缺口；没有承接方时原任务保留协调责任，可暂停等待。
4. 原任务引用回执并按现有 PDV 门禁逐项交代未验项目后可以结束。接手人负责复查，现场通过或要求撤销时关闭缺口。重现另开一轮。配置通过不直接解除红灯，只凭同平台覆盖证据消警。协调不可用时正常执行本地测试和归因，其他设备可继续认领；人工接管须另有排他依据。
