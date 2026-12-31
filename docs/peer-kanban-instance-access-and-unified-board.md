# 跨实例统一看板与对端访问

一个 Kanban 实例（来访实例）可以在自己的看板和 CLI 里查看并操作另一个已配对实例（所属实例）上的任务。任务、会话、工作树和权威状态始终留在所属实例；所有写操作由所属实例执行。本文说明机制、权限、操作方法，以及首版的边界。

背景与路线取舍见 `.plan/docs/multi-machine-kanban-runtime-federation-evaluation-deferred-until-route-decision.md`（浏览器直连多 origin 已排除，这里走的是服务端转发）。

跨实例受托运维见 `my-ai-setup` 的全局技能 [kanban-cross-instance-delegated-ops](https://github.com/RealmX1/my-ai-setup/blob/main/skills/kanban-cross-instance-delegated-ops/SKILL.md)，配套的 Linux VPS 受限 SFTP 存储运维见 [vps-restricted-sftp-storage-ops](https://github.com/RealmX1/my-ai-setup/blob/main/skills/vps-restricted-sftp-storage-ops/SKILL.md)。

## 术语

- **持久实例身份**：`persistentKanbanInstanceId`（12 位 `[a-z0-9]`）加显示名，一个数据根一份，首次需要时生成后不变。它与每进程一换的 `kanbanRuntimeInstanceId`、runtime 进程实例 ID 不是一回事。
- **所属实例 / 来访实例**：按一次访问的方向说。同一个实例可以同时是别人的所属实例和别人的来访实例。
- **grant**：所属实例签发给某一个来访实例的访问授权。单向：A 能访问 B 不代表 B 能访问 A。
- **限定项目 ID**：`<persistentKanbanInstanceId>~<workspaceId>`。来访实例一侧用它指代所属实例上的项目；所属实例永远只见到裸 `workspaceId`。两台机器上同名目录的项目 `workspaceId` 相同，任务号也各自分配，限定 ID 是不串线的前提。
- **卡片定位**：实例 + workspace + 任务 ID + 创建代次（`taskIncarnationCreatedAtEpochMs`），会话再按会话 ID。

## 权限

grant 有三档，逐级包含。档位按设备授予。驾驶舱等仅限本人浏览器的入口还会单独核验身份。

| 档位 | 中文 | 能做 |
| --- | --- | --- |
| `read` | 只读 | 运行时直连读取所属端脱敏用量摘要、核对共用 Claude 账号活动，列项目与任务、查卡、读主会话与侧会话历史、读看板与 diff、查看任务原生可视化及已保存修订、读投递队列、按原键查自己发过的消息与建过的卡的结果 |
| `operate` | 操作 | 以上，加发消息、建卡、编辑、评论、搁置、开始、转 Review、移列、进 Done、从 Done 恢复、单卡永久删除（按任务 ID 与创建代次核对）、会话起停与恢复；读写 prompt 库与编辑草稿 |
| `act_as_user` | 视同本人 | 以上，加浏览、预览和下载任务工作目录文件（含隐藏和忽略文件）、本人浏览器添加项目、任务终端的 WebSocket 与原始 PTY 输入，以及答复 agent 的待答问题（向人提问、工具权限请求） |

几点必须知道：

- **档位管「能做什么」，标记对所有写操作一律生效。** 来访方的每一次写操作（含被拒的尝试）和每一条终端连接，所属实例都记进来访记录（见下文「来访记录」），与档位无关，也不进任何 agent 的上下文。
- **`operate` 与 `act_as_user` 的分界是「所属机器的 agent 能不能看到操作来自别的设备」。** `operate` 经看板自己的渠道下指令，agent 能看到来源：消息正文前加来源行，Queue 显示来源设备。`act_as_user` 在 agent 自己的交互里替所属用户出手：在终端里键入、回答 agent 的提问、批准它的工具权限请求。agent 看不到这些操作的来源，视同用户本人；所属实例仍记下是哪台设备做的。
- **`act_as_user` 等同 shell 级信任。** 能向 agent 的 TUI 直接键入，就能在所属机器上执行任意命令；批准一次工具调用同理。给免确认的 agent 发消息（`operate`）本身也能间接做到这一点，所以后两档不是硬安全边界。真正的边界在 `read` 与 `operate` 之间。
- 看板任务详情和驾驶舱能答复各自支持的待答问题，CLI 没有作答命令（本机与跨机都没有）。以后要让别处的 agent 作答，做成结构化命令（列出问题、选项与说明，按选项 ID 作答），落在同一档。
- **终端只面向人。** 任务终端的中继给坐在来访设备前的人用（进入原 TUI 续接）；不给 agent 提供读写终端的工具——agent 之间的操作一律走 CLI 与结构化 procedure。
- **grant 的范围是整台实例**，不分项目：持有 grant 的来访方能看到所属实例登记的全部项目。
- **用户自己的终端在任何档位都不可达。** 首页 shell、详情页 shell 与历史侧边栏 agent 会话（会话 ID 以 `__` 开头）对来访方一律拒绝，包括终端升级与所有 procedure 的入参。
- **撤权与降档立即断开已建立的终端连接**（改权时立即清扫，另有 2 秒一次的复核兜住 runtime 之外的改写）。
- **「接收新任务」是独立开关。** 实例级设置 `acceptsNewTasksFromPeerInstances`，默认关。关着时即使来访方有 `operate` 也拒绝建卡，已有任务照常可读可操作。
- **永远不经对端通道的操作**：全局配置写入、部署、runtime 重启与停止、通用项目登记与项目删除、整列永久删卡（单卡按任务 ID 与创建代次核对的永久删除经 `operate` 档开放）、`runCommand`、shell 终端、`openFile`、hook ingest、grant 与对端管理、整板 `saveState`、git 同步、切分支、丢弃改动、把任务转到别的项目。这些继续走实例自己的管理渠道。
- **不转发**：对端入口收到的请求不会再转给第三个实例。Mac mini 要看 ws-a，必须自己持有 ws-a 签发的 grant；另一台来访实例离线不影响它。
- 来访实例的 agent 可经 CLI 使用一般跨实例操作。驾驶舱等要求本人浏览器的入口另有核验。

权限表是 `src/core/peer-kanban-instance-ingress-procedure-classification.ts`，**默认拒绝**：不在表里的 tRPC procedure 对来访实例不可用，来访实例一侧也不会转发它。新增 procedure 忘了登记只会让它在远端项目上不可用，不会漏权限。

### 添加项目

Add Project 先选择目标设备，再选新建、已有目录或 Git Clone。目标机无需已有项目。当前页面连接的实例为默认值，浏览器与它同机时还可使用系统选择器。

升级后已有「视同本人」配对可直接使用，无需开启接收任务。只允许经本人浏览器验证、单跳、专用的 `projects.serveCreation`。握手缺少 `supportsProjectCreation` 时提示升级。旧的添加、通用目录浏览、系统选择器及删除接口不向来访者开放。对端仅能在目标机最常用的项目父目录与 ~/Documents/GitHub 内选择目录，排除 HOME 及其祖先。设备离线、授权不足或路径越界不会改在本机执行。

新建会创建同名目录，初始化 main 和空提交。默认以目标机 gh 在 github.com 登录的个人账号创建同名私有仓库，核对身份后推送。可取消勾选仅建本地仓库。已有目录的首次提交须单独确认，会收录全部未忽略文件。克隆请用不含凭据的 HTTPS 或 Git SSH 地址，凭据留在目标设备。两者均不新建 GitHub 仓库。

失败后可用原请求重试。GitHub 失败可改选仅登记本地，此时已建远端或 origin 不会删除。若建仓响应丢失且未能记录仓库 ID，不会接管同名仓库。请在 GitHub 核实后再处理关联。目标机在运行时主目录下的 project-creation 保存请求和步骤回执，供重试时校验。

### 驾驶舱

普通点击驾驶舱在当前页切换。需要多屏时，在驾驶舱点「弹出独立窗口」，原页面返回看板。原看板再次点击驾驶舱会请求聚焦它弹出的同源窗口。浏览器可能限制自动置前，可手动切换。关闭后再次点击恢复同页切换。修饰键和中键仍使用浏览器原生链接行为。

对端只开放实例级 `cockpit.serve`。读写都需要 `act_as_user`。本机先核对浏览器会话、同源请求和已绑定的页面 nonce，排除 CLI、agent 和来访请求，再经配对通道附上专用会话摘要和本人身份声明。所属端核对授权档位、grant 绑定的发起实例、声明和摘要，仅受理列明的驾驶舱操作。每页通过一条同源长请求等待各设备变化。

驾驶舱读取对端清单或转交对话时，已绑定并通过上述身份检查的握手可以带回可选的 `cockpitHost`。它说明是否配置全局 Agent 以及是否支持远端问答。已配置时，可附带启动参数登记的首个非回环 HTTPS 浏览器源。双方都检查地址，普通配对和诊断不携带此信息。旧端没报地址时只提示去所属设备打开，不能把配对端口当成网页。每次调用前复核 `configured` 和 `supportsConversation`。两者都明确为真才发对话请求，旧端仍显示原入口。

**全局 Agent 对话**。未在本机配置时，浮窗可直接与唯一已发现的主持端问答。已配置但未启动时，本人可按当前版本启动问答，不能归档、接续委托或签发。只支持主持端的事项引用。每个展开的可见页面单独等待变化，最多 20 秒一轮，转发超时为 35 秒。每台目标最多四个在途对话等待，超额退避。两端共享收录状态和经检查的最终回答。停止只针对所见回合。断线后自动重连，发送结果不明时只按原输入号查，不自动重发。

来访端与语音输入都只能问答，不能作为派活或改口依据。本人身份由来访运行时核验，主持端信任已配对运行时的声明。持有完整 `act_as_user` 令牌且能模拟整套运行时请求的一方无法靠同一套头部独立辨别。仅向可信设备授予该权限。

历史只在开窗页内存展示，草稿、引用和待核编号按主持实例隔离在标签页。录音和识别走开窗端配置，待重试录音在该浏览器最多暂存 24 小时。只向主持端传定稿、识别文字与撰写来源，朗读使用浏览器系统语音。主持端保存唯一的对话和原话，注明打开设备的持久 ID。仅本机对话仍写 v7，首次受理来访消息后写 v8。**写入 v8 后不能直接降级**，避免旧程序丢失来源后把远端键入误作本机执行依据。

原会话使用项目、卡片和会话标识读取已有的只读文档记录。对端项目沿用实例限定的项目 ID。首次打开从最近一页起最多查三页，按结构化提问或正文定位。未匹配或被阅读过滤器隐藏时显示最新记录并说明原因。切换事项、调宽或收起阅读栏都不会启动或续接会话。

版本核对、处理记录、回执和原话都留在事项所属端。跨端原话用第四版记录打开设备的持久 ID。**写入第四版后不能直接退回旧程序**，旧版无法解析这些记录，会暂停追加原话。两台可先后升级，缺少驾驶舱能力的旧端会明确提示。

默认包含全部已配对设备。本人可在缺失提示或「数据来源」点「先不看这台」，在「数据来源」点「恢复」。选择保存在本机运行时，对访问这台运行时的所有浏览器生效，其他设备的设置和配对权限不变。停用后不再读取该端清单或计数，仍可按原请求号核对结果未知的提交。

## 操作

以下命令都在各自机器上对本机 runtime 执行。实例级管理只在本机主端口可用，对端入口上一律拒绝。

### 配对（A 要访问 B）

在 B 上：

```bash
kanban instance show                                   # 看本实例身份与当前设置
kanban instance set-name --name "ws-b"                 # 可选：改显示名
kanban instance settings --ingress-host <B 的可达地址> --ingress-port <端口>   # 开对端入口，立即生效
kanban instance grant issue --accessor-name "M2" --permission read           # 输出一次性配对码
```

配对码含令牌明文，只显示这一次。经已有的管理渠道（例如 SSH）带到 A。

在 A 上：

```bash
kanban instance peer add --url http://<B 的可达地址>:<端口> --pairing-code-file <文件>
# 或经标准输入传入配对码（避免配对码出现在命令参数或 shell 历史中）：
pbpaste | kanban instance peer add --url http://<B 的可达地址>:<端口> --pairing-code-stdin
# 或从临时文件重定向：kanban instance peer add --url http://<B 的可达地址>:<端口> --pairing-code-stdin < /path/to/pairing-code.txt
kanban instance peer check --instance ws-b             # 可达性、当前档位、版本兼容性、是否接收新任务
kanban instance projects                               # 各已配对实例上的项目
```

对端入口是 runtime 进程内另起的一个监听，与浏览器主端口分开：每个请求都必须带未撤销的 grant 令牌，带 `Origin` 头的请求一律拒绝（浏览器因此无法跨站冒用令牌），只挂 tRPC 与任务终端升级，不提供页面。入口地址可以是 tailnet 地址，也可以是一条手动开的 SSH 端口转发的本地端。

### 调整与撤销（含双向授权快捷入口与方向确认规则）

```bash
kanban instance grant status [--instance <name|id>]    # 并列核对本机 ↔ 对端的双向权限与实例开关
kanban instance grant list                             # [单向] 仅列本实例签发给来访实例的 grant
kanban instance grant set-permission --grant-id <id> --permission operate   # [单向] 仅改「本机 → 来访方」
kanban instance grant set-bidirectional-permission --instance <name|id> --permission act_as_user --peer-ssh <user@host>
kanban instance grant pair-bidirectional --peer-ssh <user@host> --permission act_as_user
kanban instance grant revoke --grant-id <id>           # [单向] 不可恢复
kanban instance settings --accepts-new-tasks true
kanban instance access-log --limit 50                  # 其他实例在本实例做过的写操作与终端连接
```

- **双向快捷入口与安全边界**：对端入口（HTTP）按安全边界始终禁止远程修改 `grant` 或实例设置（避免低权对端自我提权）。同级的双向快捷入口 `set-bidirectional-permission`（已双向配对时同步改权）与 `pair-bidirectional`（初次双向配对或补齐缺失反向；配对码经 SSH stdin 送至 `--pairing-code-stdin`，不落远端命令参数）通过既有带外管理通道 `--peer-ssh <ssh-target>` 在目标机本地调用 `kanban`，执行前强制核对目标机的 `persistentKanbanInstanceId` 防连错机器，完成后经握手复核两端一致。未提供 `--peer-ssh`（或带 `--dry-run`）时采用 fail-closed：不单边修改，直接输出两端对照现状、一步 SSH 命令与两端精确手工命令。
- **Agent 执行前方向确认规则**：`kanban instance grant` 及下属各命令的 `--help` 与 JSON 输出均内置方向提示——若用户未明确说明本次授权是**单向**还是**双向**（例如只说「把两台机器权限放到最高」），或指定了单向却未明确**哪一台实例向哪一台实例授予该档位权限**，Agent 执行前必须先向用户再次确认，并视需要确认是否同步调整实例级开关 `--accepts-new-tasks` / `--releases-tasks`。

入口每次鉴权都重新读授权文件，降档与撤销在下一个请求生效。撤销后要恢复访问必须重新签发并重新配对。B 的 runtime 没在跑时，`revoke`、`set-permission` 与 `settings` 直接改写对应文件（与 runtime 同一份 schema 与文件锁）。

**传输安全（可选端到端 TLS 与证书指纹固定）。** 对端入口默认明文 HTTP（适合仅在 Tailnet 内直连），也支持启用端到端 TLS（经中转 VPS 隧道传输 `operate` / `act_as_user` 流量时强烈建议启用，消除中转机可见明文令牌、看板内容与 PTY 的风险）：

```bash
# 在所属实例上启用自签端到端 TLS（零外部依赖自动生成 ECDSA P-256 证书，签发配对码时自动携带 SHA-256 指纹）
kanban instance settings --ingress-host 127.0.0.1 --ingress-port 3611 --ingress-tls self-signed
kanban instance show          # 查看生效的证书 SHA-256 指纹
kanban instance tls rotate    # 主动轮换自签证书（立即热重建监听）
```

来访实例使用带指纹的配对码经 `https://` 完成配对后，tRPC、状态流 WebSocket、跨实例认领与终端 WebSocket 四条出站通道都会在 TLS 握手完成、发送 `Authorization` 头之前先校验对端证书 DER SHA-256 指纹（不受 `127.0.0.1:13611` 隧道或 `100.x.y.z:3611` 直连主机名变化影响）；指纹不匹配立即阻断并绝不降级成明文。未启用 TLS 且绑定非 loopback / tailnet 地址时，`kanban instance show` 会给出警告。

**多端点免重配对热切换与故障归因。** 每个已配对实例可维护有序候选端点列表（例如「经 ZoroCloud 隧道 `https://127.0.0.1:13611`」+「Tailscale 直连 `https://100.x.y.z:3611`」），保留原有 grant 令牌、固定 TLS 指纹与离线看板缓存：

```bash
kanban instance peer set-url --instance ws-a --url https://127.0.0.1:13611
kanban instance peer endpoints add --instance ws-a --url https://100.96.53.77:3611 --label "Tailscale 直连"
kanban instance peer endpoints list --instance ws-a
kanban instance peer endpoints probe --instance ws-a             # 并行探测全部候选端点与延迟
kanban instance peer endpoints use --instance ws-a --endpoint tailscale   # 热切换并立即重连状态流
kanban instance peer endpoints set-mode --instance ws-a --mode auto_failover|manual
kanban instance peer status                                       # 合并查看静态配置与运行态活跃端点/通道/故障归因
```

- `auto_failover`（默认）在当前活跃端点不可达时按优先级探活并切换运行态端点（不因 `401` 撤权或 `tls_certificate_mismatch` 盲切，也不重发已发出的写请求），并在切到备用端点后低频探测更高优先级主端点，连续成功 2 次后自动平滑回切；`manual` 模式固定使用指定端点（适合 A/B 对照实测）。
- 健康检查、项目目录推流与断连横幅均携带细分故障归因 `failureReasonCode`，明确区分 `local_tunnel_port_not_listening`（本机转发端口未监听 / 本地隧道未开）、`tunnel_upstream_unreachable`（本机隧道已开但远端不可达）、`tls_certificate_mismatch`（证书指纹不匹配）与 `remote_port_refused` / `connection_timeout`（远端所属实例不可达）。

**协议版本。** 每个请求都带协议号；与所属实例不一致时只放行握手与项目目录，其余请求以明确的「协议版本不一致」拒绝。

### 任务命令

给 `kanban task` 的子命令加 `--instance <显示名|实例 ID> --project <所属实例上的 workspaceId>`。不带 `--instance` 时行为与以前完全一致。CLI 始终只连本机 runtime，由本机 runtime 转发。

已支持：`get`、`list`、`conversation-session list|get`、`message`、`message-status`、`create`、`update`、`start`、`resume`、`shelve`、`unshelve`、`trash`（含 `done` / `close` 别名：仅按 `--task-id` 结案单卡，支持 `--expect-task-incarnation`、结构化结案与未勾项结案原因，拒绝 `--column` / `--preserve-path` / `--correct-existing`，严格遵守所属实例 PDV 门禁）、`delete`（仅按 `--task-id` 删单卡且强制要求 `--expect-task-incarnation`，拒绝 `--column` 整列清空）。其余子命令带 `--instance` 会被明确拒绝——它们会在 CLI 进程里读写本机的项目状态文件。

- 写命令（`message`、`update`、`start`、`resume`、`shelve`、`unshelve`、`trash`、`delete`）可以再带 `--expect-task-incarnation <createdAt>`（`delete` 必填），由所属实例核对创建代次：同号任务被删除重建后不会写到新卡上。
- `--project-path` 指本机项目，不能与 `--instance` 同给；`conversation-session` 必须显式给 `--task-id`（缺省值是本机当前任务）。
- `update --instance` 拒绝指向本机文件或会话的值（`--prep-file-path`、`--parent-session-id`、`--agent-session-initialization-id`），清除（`inherit`）仍可以。
- 每次跨机往返都按 CLI 剩余时间设上限，硬超时之前一定输出 JSON。结果不明时 `message` 与 `create` 先按原键查，确认没有才用同一个键重发；确定性的失败（参数、开关）直接报出，不重发。`create` 被权限拒绝时也先按原键查一次（回执丢失后被降成 `read` 仍能查到上次建好的卡）。
- `create --instance` 的 `--idempotency-key` 可以省略：CLI 按发起会话、目标项目与建卡内容自己算一个，原样重跑同一条命令只会得到同一张卡（输出里 `idempotencyKeyDerivedByCli: true`）。要刻意建两张内容相同的卡时给不同的键。

```bash
kanban task list   --instance ws-b --project cline-kanban
kanban task get    --instance ws-b --project cline-kanban --task-id 0030c
kanban task message --instance ws-b --project cline-kanban --task-id 0030c \
  --source my-agent --idempotency-key <键> --prompt "…" --wait-for-terminal-status
kanban task create --instance ws-b --project cline-kanban \
  --start-in-plan-mode true --title "…" --prompt "…"
```

### 界面

已配对实例的项目出现在项目列表里，带设备徽标。打开后用的是同一套工作台：看板、卡片详情、会话历史、任务终端。所属实例读不到时，徽标变橙并标明离线或访问被拒，悬停显示上次成功读取时间；打开该项目会看到说明页而不是报错。

**同一仓库在多台设备上合成一项**（9256f）。本机与已配对设备各自登记的项目仍是互相独立的工作区，界面只改变摆法：

- **同源判据**：项目 origin 的网络地址规范化后相同（`src/core/git-remote-repository-identity.ts`，与跨实例认领找本机副本同一口径）：协议不分大小写，去掉登录名与凭据（剥到 authority 里最后一个 `@`，密码含 `@` 也剥干净）、默认端口、查询串、末尾斜杠与 `.git`，整体不分大小写。scp 写法按托管惯例处理：用户名是 `git` 或没有用户名时（`git@host:org/repo`、`host:/org/repo`），相对路径与绝对路径、`ssh://` 视为同一个；用户名是别的（自建服务器上 `alice@host:repos/app` 这类）且路径是相对路径时，路径相对于那个用户的 home，身份里带上用户名，与绝对路径、其他用户的同名路径都不相同。单斜杠的 `file:/path` 与 `file://` 一样算本地路径（主流托管不区分仓库路径大小写；误合并只影响摆法，任务仍按归属读写）。没有 origin、origin 是本地路径或 `file://` 的项目没有同源证据，同名也单独成项；同一台设备上有多个项目指向同一仓库（例如重复登记）时，这台设备的这些项目都不并入。本机项目的 origin 由运行时缓存 5 分钟，改指或补设 origin 后最迟这么久跟上。规则在 `web-ui/src/utils/same-repository-projects-across-kanban-instances.ts`。
- **项目列表**：侧栏、顶栏项目切换器、Focus View 的项目筛选里只出现一项，逐台列出设备标识；点这一项打开当前所在的那个（不在组内时优先可用的本机项目，本机不可用时打开可用的远端项目），点某台设备那一行（设备标识或它的计数）打开那台设备上的项目。切换器里的计数按各设备合计，搜索覆盖组内每台设备上的目录名、路径与设备标识上的文字（本机成员可按「本机」或本机显示名搜到）。切换器合成行的数字槽位只显示这一行打开的那个项目自己的槽位，不借用组内其他设备的槽位（快捷键与清除都作用于它自己）。组内某台设备上的项目不可用（本机目录失效、远端在线但项目不可用）时，在那台设备一行标「不可用」，行头不再显示说不清是哪台的 Unavailable；设备标识已写「离线」「访问被拒」时不重复标。侧栏合成行的「…」菜单只作用于本机那一个，菜单顶部写明。Focus View 筛选里合成项只选中一部分（例如某台设备离线时选的）显示半选，点一下补齐。
- **设备标识**：本机是绿色描边、房子图标、文字「本机 · <本机显示名>」；远端是蓝色、设备图标、设备名，读不到时橙色并标离线（读屏读出上次成功读取时间）。项目列表里出现其他设备的项目时，卡片摘要行（统一任务视图的行与完整卡、Focus View 焦点卡与钉住的孪生卡头共用 `TaskCardSummaryMetadata`）每张卡都标所属设备，本机的卡标「本机」；从没配对过其他设备、列表里只有本机项目时不标。顶栏触发按钮同样标出当前打开的是哪台设备上的那个。
- **其他设备的卡整张区分**：卡面上本机的卡保持常态；其他设备的卡改用虚线外框、底色略暗（完整卡换边框线型，紧凑行与跨项目精简行用不占布局的虚线 outline，测量尺寸不变），一眼看出「不在这台机器上执行」。统一任务视图（首页与 Focus View 左栏）、Focus View 焦点卡与钉住的孪生卡头一致（`TASK_CARD_SURFACE_TONE_CLASS_NAMES_ON_ANOTHER_KANBAN_INSTANCE`）；从没配对过其他设备时所有卡都是常态。
- **归属不变**：读写、打开与建卡继续按各自的实例与 workspace 归属。跨项目条目按「项目 + 任务号」区分，两台设备上任务号相同的卡互不串线。不迁移、不注销任何项目、卡片或会话。

**单项目范围 = 同源组**（9256f 第二轮引入，be8dd 起改由统一任务视图承接）。打开的项目所在仓库在其他设备上也有项目时，单项目范围取这一组全部成员的任务，分组（Stage / Action）、时间窗、排序与其他范围同一套，见 `docs/viewing-system-scope-grouping-and-activity-window.md`：

- **数据源**：组里其他设备上的成员另读整板（`use-same-repository-member-boards-read-from-runtime.ts`，本机与远端成员均按项目摘要的变化提示去抖重读并有 15 秒低频兜底；单飞、过期应答丢弃、内容不变不重渲染、页面隐藏停读）。读到的整板在浏览器侧投影成跨项目条目，覆盖目录里的同名条目；**绝不写进会被整板保存的 `board`**。项目不可用时保留上一份；**所属实例撤销了本机的访问（`access_denied`）时不再显示那台设备的卡**，快照一并丢掉。这是浏览器侧读取，改由 hub 推送见文末。
- **身份**：条目按 `(workspaceId, taskId)` 区分，同号的卡不撞；不再有复合 ID。
- **项目 / 设备筛选**：原合成看板的设备筛选并入视图级的项目 / 设备筛选（排除集，作用于所有分区；单成员时隐藏；不能隐藏最后一个）。控件显示各设备的读取状态（读取中、读取失败显示上一份、暂不可读、只读）。
- **其他设备的卡的动作**：与其他项目的卡同一套按卡、按 workspace 的服务端卡片动作（含确认框、进 Done 前的评论框与**只读** PDV 预检——`operate` 档开放 3 个只读 PDV 查询供结案核对与填写未完成原因，禁勾选/增删/跑脚本，遇未升级的旧所属实例自动降级并由所属实例结案门禁权威裁决，以及单卡永久删除——强制按任务 ID 与创建代次核对并在确认框标明目标设备，拒绝整列清空）；所属设备读不到、只给了 `read`、协议版本不一致或项目不可用时只读。单击非 Backlog 的卡会切到那台设备上的项目并打开这张卡，范围（同源组）不变、面板不翻转；Backlog 的卡原地打开编辑器。
- **已迁出**：组里另一台设备上已有激活的认领接续卡时，它记着的来源卡只进「已迁出」分区（与 All projects 同一判据，在 core）。
- **多选发起**：在 Backlog 行上勾选，或按住 Shift / ⌘ / Ctrl 点行，可以在范围内跨项目、跨设备选中几张卡；底部操作条显示各设备选了几张，确认框逐台设备列出要发起的卡。当前项目的卡一次交给批量启动，其他项目与设备的卡逐张交给所属设备。只读、离线、迁移中与搁置的卡不能选；选择只在内存里，换范围即清空。每个选择记下选中那一刻卡的代次（`createdAt`），同号新卡不继承选择；卡离开可选集合即从选择里移除。
- **已退役**（be8dd）：合成看板的复合 ID、兄弟卡组件、两种合成排序（交错 / 按设备分段）、按成员换算的拖拽落点、列级批量动作（Start all、永久删除整列）、跨设备在途冻结列表。

### 界面建卡

在远端项目里点新建，或在 All projects 的建卡编辑器里选一个远端项目（项目名后带设备名），提交时编辑器把字段交给所属实例受理：入口与 CLI 的 `task create --instance` 相同（`workspace.createBacklogTaskCardForPeerInstance`，operate 档，另受「接收新任务」开关约束）。

- **任务号由所属实例分配**；编辑器显式发出的设置（base ref、权限档、计划模式等取编辑器里的值）照发。所属实例在握手与状态流中回报自己的全局默认 agent（与已检测安装的 agent 列表），编辑器据此直接画出所属设备默认具体是哪个 agent（绝不拿本机默认 agent 冒充对端默认，也不拿本机安装状态灰置远端选项）；所有具体 agent（含本机默认 agent）均可显式点击并发送对应 `agentId`。遇到尚未升级、未回报默认 agent 的旧所属实例时，默认项退回中性「所属设备默认（未知）」，右侧仍列出全部具体 agent 供显式选择。选择所属设备默认且额外勾选该默认 agent 的模型覆盖时，提交会一并显式钉住该 agent；若所属设备默认未知则仍要求显式选 agent 或改回默认模型。
- **默认建在本机**：上下文项目是某个跨设备同源组里的远端项目、且组里有可用的本机项目时，看板、Focus View、热键 c 与 Board Scope 的新建都默认选本机那个（`resolveDefaultTaskCreationTargetWorkspaceIdPreferringLocalMemberOfSameRepository`），会话放到本机项目上。Board Scope 没有上下文项目时兜底取可用项目，本机的优先。单项目视图停在此刻不可用的项目上、本机又没有同仓库项目时，编辑器放到可用的项目上、当前项目仍预选并说明原因，不在不可用的项目上开一个打不开的编辑器。
- **能选哪些项目**：编辑器列出本机可用的项目与全部远端项目；同一仓库在多台设备上的项目在下拉里合成一项（说明里写「在 本机 · ws-b、M2 上」，不能受理的设备逐台注明；整组都不能受理时说明开头写「暂不能建卡」），选中后下方出现「建在」一行设备 chip，点哪台就建在哪台。不能受理的设备 chip 变淡，旁边写明橙色的「暂不能建卡」，悬停给出原因。设备 chip 的在线／离线跟着项目目录实时变化；浮窗打开后从项目列表里消失的目标会被拦下并写明原因。远端项目能否受理的依据是目录读取时顺带的握手（`owningInstanceAdvertisedAccess`：所属实例给本实例的档位、是否接收新任务）。所属实例读不到、只给了 `read`、关着开关、或协议版本不一致时**只拦这个目标**：选项写明原因，选中时目标字段下说明原因并禁用所有提交入口，同一仓库在本机有项目时给出「改在本机的 X 建卡」；用户收起或隐藏了「所属项目」时临时展开它，提交按钮上方也写明原因。编辑器照常打开，本机建卡不受任何远端状态影响——早先在打开编辑器之前按上下文项目整个拒绝，上下文恰好是这样的远端项目时连本机建卡也做不了（9256f）。判据随项目目录实时更新（`task-creation-target-live-availability.tsx` 的 Context，浮窗打开时捕获的选项会过时）：打开后远端才恢复就放行，打开后才关掉接收就拦下。Board Scope 建卡的上下文项目此刻不可用（例如读不到的远端项目）时，编辑器会话放到可用的项目上（本机同仓库项目优先），远端目标仍预选并说明原因；会话项目不可用的编辑器不会打开。所属实例在线、但那个项目本身不可用（目录缺失等）时同样拦下，原因写成项目不可用而不是读不到。状态未知时放行，由所属实例在受理时判定。编辑本机任务时只列本机项目；编辑远端任务时只列它自己所在的项目（跨项目迁移不对来访实例开放）。
- **幂等**：浏览器按「项目 + 实际发出的内容」为每张卡选一个键（`web-ui-<uuid>`），记在 localStorage。结果未确认时先按原键查，查到就是那张卡；用户再点提交，只要发出的内容没变就沿用同一个键（批量建卡时前面的卡建好、列表缩短，后面待确认的卡也不换键）。新建表单刷新后不会自动恢复，要逐字填出同样的内容才会命中原键。按原键查也失败时，报错保留「所属设备可能已经建好」。收到所属实例的明确答复（建成或拒绝）后忘掉这个键。
- **创建并启动**：建好后用同一个卡片动作启动所属实例上的那张卡，并带上刚建好的卡的创建时间核对。卡一旦建好，编辑器这一步就完成了：启动失败、启动前复核未通过或结果未确认时只提示去看板上处理这张卡（带任务号），不留可再次提交的表单；所属实例受理时的提醒（例如那台设备上没有所选的 agent）原样显示。
- **不做的**：本机的项目归属分析（按钮禁用）、任务关系的同时记录（关系区不显示，关系记在所属实例的账本里）、AI 起名回填。所属实例收不下的设置（图片、复用本机的 agent 会话、Codex 推理强度、非默认对话模式）明确拒绝并列出，不悄悄丢掉。

### 所属实例离线时的旧数据

本机缓存「上次读到的远端看板」（`src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store.ts`），所属实例读不到时只读展示：

- **缓存什么**：只缓存真的读到过的看板，即浏览器打开远端项目时的轮询，与 CLI 经转发读到的 `workspace.getState`。没人看过的项目没有缓存，离线时如实说没有；不为攒缓存去定期拉所有项目的整板。
- **界面**：离线说明页下方列出各列卡片（标题、任务号、读取那一刻的会话状态，展开可看任务说明与 prompt），顶部标明读取时间。这一页刻意不复用可交互的看板组件，没有任何发往所属实例的操作入口。
- **CLI**：`task list --instance` 与 `task get --instance` 在所属实例不可达、没有按时应答、应答坏了或协议版本不一致时回落到缓存，输出带 `lastReadBoardFallback`（读取时间、读不到的原因、旧数据提示）；工作树状态与 `taskWorkspace` 不提供。写命令一律不回落，照常失败。
- **观察到撤权即删**：本机凭已存令牌被所属实例拒绝（HTTP 401）时，不论是哪条路径发现的（状态流轮询、CLI 转发、项目目录、`peer check`、终端连接），都删掉这个实例的全部看板缓存，此后离线也不再展示；移除配对时同样删除。撤权之前已经发出、之后才返回的读取不会写回（按对端的清理代次判定）。撤权后若本机一次请求都没发到所属实例它就离线了，本机无从得知，缓存保留到下次观察到拒绝或移除配对。tRPC 层的 403（档位不够做某个操作）与入口自己拒绝的请求不算撤权。
- **目录只留项目本身**：项目目录的快照与读不到时的回落只保留名称、路径与计数，进行中任务的明细与跨项目切换条目不落盘，读不到时也不下发。
- 落盘按项目节流，两次写盘至少隔 30 秒；最新一份在写盘成功前留在内存里，写盘失败就留着、稍后再写。runtime 在节流窗口内退出时，盘上那份最多旧 30 秒，读取时间按实际写下的那份标注。
- CLI 回落时，旧看板里没有的卡报「无法确认是否存在」，不报「不存在」；缓存文件在却读不出来时如实报读取失败；整板读到了、只是工作树状态没读到时照常列出任务（`taskWorkspaceGitStatusesUnavailableReason`）。

远端项目在界面上有这些限制：

- 看板不做整板保存（每个卡片动作都经所属实例执行）；「在本机打开编辑器」与项目管理动作不提供。
- 新建任务见下文「界面建卡」。
- 文件附件不可用（文件会存在本机，所属设备上的 agent 读不到）；编辑已有卡时卡片编辑器里的内联图片可以用，新建（见「界面建卡」）、侧会话首条消息与待答问题答复里的图片不可用。
- 发送失败后重发同一条消息会沿用原投递请求标识，所属实例按它去重，不会变成两条。
- 通知铃铛、历史归档与 OS 弹窗/语音只显示本机的；统一看板里非本设备任务卡的右上角**未读交棒红点**经 `/api/peer-state/ws` 独立通道实时同步（严格不进入本机铃铛与 OS 提醒），在具 `operate` 及以上权限且在线时打开远端任务自动回写所属实例同步熄灭红点（`read` 档不发远端写请求，仅本浏览器会话临时遮罩）。
- 关联预览弹窗（`workUnit.getDirectlyRelatedTaskPreviewPage`）在 `read` 档开放跨实例转发，并将指向本机的跨设备条目重定位为本机可读卡片表达；PDV 入口在远端卡上自动隐藏，只读/断连/协议不兼容时贴纸以只读方式展示。完整关系图、PDV 执行、可视化发布与自动预览请求、findings、跨项目搜索、拆出独立任务、撤销或更正结案、删除工作树、自动续跑与连接重试、终端暂存（Ctrl+S）仍只在所属实例上可用。
- 远端 ACP 会话的聊天面板不实时更新（PTY 终端不受影响）；当前打开远端项目的资源占用药丸（RSS/CPU/孤儿进程/Token）与排队 Prompt 数量（`N queued`）随 `/api/peer-state/ws` 实时推送与首帧补发。

### 在统一看板查看其他设备的任务可视化

在统一看板打开其他设备的任务，手动进入「可视化」面板。只读档就可以选择产物、切换历史版本、展开和在新标签页阅读。首次打开默认展示最近发布的产物，阅读中遇到更新可以选择「加载最新版本」。指定修订的链接在来访设备上打开，始终指向原设备的任务和修订。

两端都需要支持此功能。握手、目录和状态流在协议 v1 上增加可选字段 `supportsTaskVisualizationRead`。旧设备未声明时提示升级，不影响其他已支持的功能。协议版本不一致时仍只允许握手和目录。每次取内容都使用当前配对授权，遇撤权请在所属设备核对授权并重新配对。连接中断后不提供离线副本，重连会重新核对权限并尝试恢复所选版本。已传到浏览器的字节无法追溯收回。

跨实例不提供发布、请求自动预览或自动投递回执。资源仅允许从该次预览的包内加载，依赖公网 CDN 的产物需在发布时将所需文件声明为关联资源。具体隔离与失败恢复见[任务 HTML 可视化](task-visualization-artifacts.md)。

## 机制

### 远端主会话交接

普通交接由 `operate` 受理。强制交接和等待中的中断操作仅向已核验的 `act_as_user` 看板网页开放。来访实例独立转发请求，核对浏览器会话后附交接专用证明，所属实例在写入时复核来源、授权和网页身份。旧实例未声明能力时仅可等待。CLI、普通重试与自动操作不能借此取得强制中断权限，跨实例仍禁止覆盖汇报正文及指定主机路径。

### 请求转发

浏览器或 CLI 带着限定项目 ID 发来的 tRPC 请求，由本机 runtime 在进入本机处理之前接走（`src/server/peer-kanban-instance-trpc-request-forwarder.ts`）：

1. 只转发权限表里作用域为 `workspace` 的 procedure。一个 batch 里有一个不可转发，整个请求拒绝；客户端用 `splitLink` 把不可转发的 procedure 分到不带项目的客户端，正常不会混进来。
2. 页面 nonce 在本机校验。nonce 与 CLI 声明头不随请求发往所属实例。
3. 请求里的项目 ID 由限定改成裸的；属于别的实例或本机的 ID 直接拒绝。响应里的项目 ID 由裸的改成限定的（`src/core/peer-kanban-instance-workspace-id-json-rewriting.ts`）。承载项目 ID 的键名在该文件里逐个登记，不用后缀匹配。
4. 读请求超时 20 秒、写请求 25 秒，都短于本机 CLI 自己的预算，并允许上游协商 gzip/br 压缩以减少大看板传输耗时。只有读请求、且只在连接没能建立时自动重试一次；超时不重试。写请求发出后的任何失败都报「结果未确认」，不重发。
5. 改写器不进入不透明子树（工具调用原文、协议元数据、证据、转述的发起方、跨实例认领字段里指向对端实例的卡引用等），那里同名的键属于别的命名空间。

限定项目 ID 绝不能进入本机的 workspace scope 解析。拦住它的是两道明确的检查：本机 runtime 在解析 workspace scope 之前把所有带 `~` 的项目 ID 交给转发层（不可转发的 procedure 直接拒绝），以及项目索引里查不到这样的 ID。以 `workspaceId` 拼路径的函数本身不做校验，不能指望它们兜底。

### 来源归因

写请求转发前，本机把发起方（哪张卡的 agent、哪个页面）解析出来，随请求转述给所属实例。所属实例把它记成 `kanban_peer_instance_forwarded_actor`：来源实例取自 grant 的绑定（不取请求自述），显示名用签发 grant 时所属实例起的名字，转述的发起方原样留档。这个行动者在确认、门、义务规则里按「未解析」处理，也绝不映射成所属实例上同号的卡。

10d58 起，跨实例建卡的创始来源双向可见（全文见 `docs/task-creation-origin-metadata.md`）：

- 转述的发起方追加可选键 `originActorConversationSessionContext`（kanban 会话 ID、原生会话身份，以及按本机卡片当时主会话绑定判出的 `kanbanTaskConversationSessionRole`）；旧所属实例原样留档、不读它，协议号不变，转述头超过 4 KB 时照旧整个省略。
- 浏览器在远端项目里点提交时带 `boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture"`；本机转发层只在页面 nonce 已校验、本机只解析到「来自页面、缺标注」，且这一批全部是建卡、每项都带同一个标注时，才把发起方细化成用户手势再转述（转述头是整批共用的）。
- 所属实例对转述的卡或独立会话做形状校验（ID 字符集、卡必带代次、不接受限定项目 ID），通过才投影出以「另一实例上的工作单元」为锚点的 `provenance_created_by`，关系专有属性标明「对方设备自述，未核实」；形状不合法时创建者降为「无法判定」，不投影关系。
- 来访实例拿到建卡成功应答、或按原键查到建卡结果后，在本机账本后台补记 `task_card_creation_on_other_kanban_instance_confirmed`（不等待；按「所属实例 + 项目 + 任务号 + 代次」幂等），记在转发原建卡请求时的发起方名下；本机来源卡的关系邻域因此列出「在另一实例上建了 X」。
- `workUnit.getTaskCreationOrigin` 在 read 档开放；本机转发层把应答换算到本机命名空间一次（所属实例自己的引用 → 另一实例上的工作单元，指向本机的 → 本机引用），「读取方」改成本机。
- 对端出口按键名剔除 `peerKanbanInstanceAccessGrantId`。
- 来访记录在入参没有 `taskId` 时从结果里取，跨实例建卡的记录能指认建出的那张卡。

### 消息

跨实例消息沿用同机语义（队列、会话门禁、回执状态机、作者归因），差别两处：

- 投递记录由所属实例的 runtime 建并落定（`runtime.deliverPeerInstanceOriginatedTaskMessage`）。账本键是 `peer:<grantId>:<原始键>`：命名空间是所属实例签发的 grant，来访方无法自选，不同来访方用了同一个键互不干扰。
- 所属实例在正文前加一行来源，例如 `【跨实例消息｜来自 M2 · cline-kanban/cc1b8 的 agent】`。单行斜杠命令（`/compact` 等）原样送达，不加来源行，归因只记在投递来源与账本里。带 prompt 的 `runtime.startTaskSession` 与侧会话的首条消息同样加来源行。按卡片启动（看板上的「开始」、`task start --instance`、界面的「创建并启动」）用卡上已有的 prompt，不加来源行：谁建的卡、谁改过 prompt 记在所属实例的来访记录与关系账本里。Queue 的来源标签同样写明设备与发起方（含空闲门控排队的消息）。
- 已经受理过的请求先按原键返回当时的记录，不再看卡现在还在不在：消息送达后卡被删除或重建，回执丢失的那次重试仍能得到原记录。

agent 发的正文在另一台机器上同样只是协作上下文（`context_only_never_quote_as_user_statement`），不能当作用户批准。

连接中断、结果不明时，CLI 先按原键查记录。本机转发器在响应头中带回首次实际使用的授权摘要。只有查空且授权摘要仍匹配，CLI 才按原请求同键重试一次。重试不依赖本机账本可写，能记账时计入同一行。没有首次响应头则保持未知，不重试。换授权后同键也不会去重。可能已经送达时不要换键重发。

#### 本机发送记录

```bash
kanban task message-outbox
kanban task message-outbox --unresolved --limit 50
```

只列本机发往其他实例的程序消息，覆盖立即投递和等空闲。每次显式发送占一行。只记未确认会漏掉明确失败，也无法回看发送历史。记录在本机运行时目录的 `peer-kanban-instance-access/outbound-task-messages.json`，权限 0600。采用独立文件，远端项目无需在本机登记，也不会被本机的待投递清扫处理。按准备时间保留 30 天以便跨周排查，最多 2000 行以限制每次整文件重写的成本。满额淘汰最老的记录。读取过滤过期行，写入和后台维护清理。

**监控接入**　调用 `src/peer-kanban-instance-access/outbound-task-messages.ts` 的 `listOutboundTaskMessages({ unresolved, limit })` 或本机 `peerInstanceAccess.listOutboundTaskMessages` 查询。参数均可省略，默认全部，limit 范围 1–2000。只读本机，不发网络请求、不修复文件，来访实例无权调用。CLI 另加 ok 表示查询执行情况。返回字段如下。

|字段|含义|
|---|---|
|coverage|ok 表示保留范围内未发现缺口。gap 表示历史有损坏、漏记或容量截断。unavailable 表示当前账不可读，不能把空列表解释为没有异常。|
|recoveredAt、missedAt、truncatedAt|最近保全坏文件并新建、写失败、满额截断时间，未发生时省略。文件不可写期间写失败标志保留在本进程，下次写成功时持久化。|
|total、items|筛选后、截取前的总数，以及从新到旧的记录。unresolved 排除三种已有送达证据的结果。|
|id、preparedAt、updatedAt、requests|本次发送标识、准备和更新时间（Unix 毫秒）、可能发起的请求次数。0 表示没有发出。|
|instanceId、grantId、workspaceId、taskId、expectedCreatedAt、attemptId|实际目标及可选指定代次、会话。未配对时仅有用户输入的目标标识，grantId 为空。|
|sender、actorHash、idempotencyKey、promptSha256、byteLength|能识别时的发起卡、发起人摘要、原键、正文摘要及 UTF-8 字节数。不保留正文、来源行、错误原文、凭据或用量数据。redacted 表示有标识被替换。标识须通过字符、长度和额度隔离检查，异常标识只保存摘要，不自动补查。|
|status、reason|preparing 准备发出，accepted 仅受理，delivered 已确认，queued 已提交并排在当前回合之后，native_accepted 有原生接受证据，failed 明确未投递，unknown 未知。reason 为可选固定原因码。送达不表示已经完成工作。|
|remoteStatus、failure、nativeAcceptance、remoteSha256、remoteCreatedAt、remoteUpdatedAt|所属实例的终态、失败原因、接受通道、含来源行的摘要与所属实例时间。即使后来补证成功，仍可查看原失败。|
|maxWaitForAgentIdleMs、checks、nextCheckAt|可选的空闲等待预算、后台已认领的核对轮数和下次检查时间。null 表示停止自动核对。|

本机转发端在发包前和回写时各最多等待记账 450 毫秒。准备记录写失败就跳过本次回写，照常发送并用 outboxWarning 提示。等待超时时，已启动的写入和随后的回执写入仍按顺序完成。标识写入时扫描，历史记录只校验存储格式。缺口时间只展示最近 30 天。坏文件在下一次写入时另名保留，原子替换失败时原路径仍可读。仅后台核对和人工查询可以在发送结束后补证，均不重发、取消或改写对端回执。多个 runtime 可能共用 HOME，每轮在文件锁内先扣次数，锁外联网。按准备后 45 秒、2/6/15 分钟、1/3/8/16 小时、24 小时 5 分和 24 小时 30 分各检查一次，休眠跳过错过的时点。每轮最多 10 秒，25 小时停止。显式等待另受 CLI 截止和 60 次轮询限制。

固定原因码中，unpaired 表示成功读取的配对列表中没有目标，revoked 表示授权编号变化或对端拒绝令牌，replaced 表示任务代次不符，conflict 表示明确的幂等冲突，ambiguous 表示回执无法唯一归属，missing 表示未查到记录，invalid 表示无法识别回执，rejected 表示明确拒绝，unsafe_identifier 表示不保留异常标识原值，unconfirmed 表示可能发出但缺确认，expired 表示自动核对预算用尽。暂时读不到回执时保留已有受理证据。查询仅在即将落定终态时读卡。读卡失败先保存回执字段，保留上次本机判定，下一轮再核。修改显示名或端点等配置变化只丢弃在途核对结果。核对期间发现原授权失效则将未决记录标为未知。

原键查询依据目标实例、授权、项目、任务和键定位。用所属端的记录创建时间与当前卡创建时间比对，旧代次记未知，删卡不抹掉历史。已确认历史不降级。配置代次只用于防止过期查询；已收到的发送直答仍按实际授权和摘要校验。同键发送的正文摘要、会话要求或发起方存在差异时，不分先后，查询命中不能确认任何未决行。直答仍能按实际摘要确认。明确查空时不判冲突。

**已知限制**

- 同号卡重建后复用旧键直发，所属端可能返回上一代回执。直答不额外读卡。上线前、已淘汰或漏记的同键历史也可能导致误认。不同消息应使用不同的键。
- 同毫秒乱序只防止受理覆盖原失败，并允许补充原生接受证据，无法给全部同毫秒事件排序。
- 单行格式不合规也会触发整份原件保全，下一次写入继续保留能辨认的行。完全不可读时只能新建账本，原件留在同目录。

### 建卡

`workspace.createBacklogTaskCardForPeerInstance`：有效设置（base ref、默认 agent、权限档）由所属实例按自己的仓库与配置解析。每个项目一份受理记录，整个受理过程在它的文件锁内完成，所以同键重试和并发的同键请求只会建出一张卡。建卡前先从全局任务身份登记簿取一个任务 ID 写进 pending 记录，建卡用这个 ID；受理在建卡前后中断时，重试按这个 ID 认领看板上的卡，不按内容猜。「接收新任务」开关在查过受理记录之后才判断，已建过卡的请求在开关关闭后重放仍拿到原卡。`workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus`（只读档）按原键查建卡结果。指向来访机器本地文件或会话的选项（prep 文件、复用原生会话、父会话）被拒绝。

### 状态流与临时断连容错

远端项目的目录与看板由本机的状态流 hub 下发，浏览器仍然只连本机：

- **对端状态流 WebSocket（`/api/peer-state/ws`）**：有浏览器连接时，来访实例向每个已配对实例建立一条长连接状态流（`src/server/peer-kanban-instance-state-stream-client.ts`），沿用协议 `v1`。所属实例以只读方式实时推送本机项目目录（`peer_projects_updated`）、实例级未读交棒红点快照与增量（`peer_unread_handoff_tasks_snapshot` / `peer_unread_handoff_tasks_updated`）、已订阅项目的看板基线与增量（`peer_workspace_snapshot` / `peer_workspace_delta`）、会话摘要更新（`peer_task_sessions_updated`）以及资源占用快照与排队 Prompt 投影（`peer_task_resource_usage_snapshots_updated` / `peer_queued_task_prompt_deliveries_updated`，首帧后立即补发最新缓存），绝不改变所属实例的 `activeWorkspace`，也不转推第三台实例的项目。所有对外消息同样经过浏览器投影、过滤合成会话（`__` 开头）与出口脱敏。grant 被撤销或档位变化时，所属实例立即断开该状态流。
- **向后兼容回退**：若所属实例尚未升级、对 `/api/peer-state/ws` 返回 `404`，来访实例自动静默回退到 HTTP 轮询（启用 gzip 压缩、`projects.list` 使用 30 秒可用性 TTL 缓存、探测超时 10 秒、看板读取超时 15 秒）。
- **滞回判离线与前端原地保活**：`401` 撤权仍首次即刻生效、清缓存并退出远端界面；临时网络抖动或大看板读取超时不会立刻把整台对端标为离线——`workspace.getState` 超时先发 3 秒轻量 `handshake` 复核，对端在线时不翻为 `unreachable`；连续 3 次临时失败（或状态流断开超过 8 秒快速重连宽限期）后才标记 `unreachable`，同时保留内存项目列表。正在被查看的已水合远端项目遇到临时断连时，前端原地保留看板、`selectedTaskId`、URL `?task=` 与 Focus View 不闪退，顶部显示非破坏性重连横幅与「立即重试」按钮（经 `recheck_peer_project_availability` 穿透退避立即重检）。

远端项目的本地 `workspaceMetadata` 监视器不探测（`workspaceMetadata` 为 `null`）；跨项目与远端卡片的 Worktree / Git 摘要遥测由本机 `projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries` 按 `peerId` 并行扇出至各在线对端（单对端 6 秒超时、老版 403/404 内存冷却、仅 401 走撤权观察），复用对端 `fs-stat` 缓存，并在移动端卸载左栏时为当前聚焦远端任务保留单条目轻量轮询。

### 终端与只读默认文档阅读模式

- **只读 / 非 `act_as_user` 档位默认进入文档阅读 Focus View**：当远端项目的 grant 档位为 `read` 或 `operate`（不支持交互式终端）时，聚焦任务直接默认渲染「以文档阅读会话记录」（`TaskConversationTranscriptDocumentReaderPanel`），不挂载 `AgentTerminalPanel`、不发起任何终端 WebSocket（含跨项目打开时的终端预热），并在顶部标明当前档位与在所属实例升级为 `act_as_user` 的 CLI 命令。`read` 档位下同时禁用详情页写操作；ACP 面板亦支持 `isReadOnly` 禁用输入模式。动态升级为 `act_as_user` 后自动切回实时终端。
- **`act_as_user` 远端终端转发**：浏览器打开远端任务终端时，本机转发器（`src/server/peer-kanban-instance-terminal-websocket-forwarder.ts`）向所属实例重发升级请求（带令牌与裸项目 ID，不带浏览器的 Origin 与 Cookie）。所属实例在升级时按需懒加载已注册项目的 `TerminalSessionManager`，并给来访观看者 ID 加前缀，避免顶掉所属实例自己的终端。上游返回 `101` 后建立双向 TCP pipe（启用 `noDelay` 与 keepalive）；上游返回 `401`/`403`/`404`/`426`/`5xx` 或建连失败时，转发器在本地完成升级并以确定性关闭码（`4401`/`4403`/`4404`/`4426`/`4502`）与清晰中文原因关闭。前端在 `controlSocket.onopen` 后才启动快照恢复超时（远端 10 秒），遇到 `4502` 保留画面不消耗 3 次恢复预算，并在所属实例恢复在线或权限升至 `act_as_user` 时自动重连，同时提供手动「重试连接」按钮。

### 出口兜底

对来访实例的每个响应都按键名深度剔除仅限本机 runtime 的会话字段（`codexNativeSessionControlEndpoint`、`agentSessionForkReplayLaunchArguments`），并抹掉 git 远端 URL 里内嵌的凭据，不依赖每个 procedure 各自记得投影。错误响应里的调用栈也去掉。

### 入口生命周期

设置文件不合法时入口保持关闭并告警，本机看板照常启动；监听失败（端口被占、地址未就绪）后按 5 秒起、最长 60 秒退避重试；换监听地址或关闭入口时主动断开全部已建立的连接；runtime 退出排空阶段与主端口同时停止受理。

### 来访记录

所属实例把其他实例经对端入口做过的每一次写操作（mutation，握手除外；被档位拒绝的尝试也记）和每一条终端连接记下来（`src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log.ts`）：时间、grant、来访实例与显示名、档位、procedure、项目与任务、来访方转述的发起方（照录，无法核实）、结果；终端按连接记开合与来访方发来的字节数，不逐个按键记。读请求量大且不改变什么，不记。

记录只留在所属实例本地（按月一个文件、只追加、0600、保留 12 个月），不进任何 agent 的上下文；写入不阻塞请求，写不进去只是少一条。`kanban instance access-log` 直接读这些文件，runtime 停着也能查。

## 存储

`~/.cline/kanban/peer-kanban-instance-access/`：

| 文件 | 内容 |
| --- | --- |
| `persistent-kanban-instance-identity.json` | 持久实例身份 |
| `peer-kanban-instance-access-local-settings.json` | 是否接收新任务、对端入口监听地址 |
| `issued-peer-kanban-instance-access-grants.json`（0600） | 本实例签发的 grant，只存令牌的 SHA-256 |
| `paired-peer-kanban-instances.json`（0600） | 本实例已配对的所属实例，含令牌明文、多端点列表、切换模式与固定 TLS 指纹 |
| `ingress-tls-self-signed-material.json`（0600） | 本实例对端入口启用 `self_signed` TLS 时自动生成并原子成对保存的自签证书与私钥 |
| `peer-project-catalog-snapshots/<实例>.json` | 各实例项目目录的上次成功读取；移除配对时一并删除 |
| `peer-workspace-board-snapshots/<实例>/<项目摘要>.json`（0600） | 上次读到的远端看板；观察到撤权或移除配对时删除整个实例目录 |
| `ingress-access-log/<年-月>.jsonl`（0600） | 本实例作为所属实例的来访记录，保留 12 个月 |
| `peer-originated-backlog-task-creations/<workspaceId>.json`（0600） | 跨实例建卡的受理记录，保留最近 2000 条已完成的 |

共用数据根的 dev、dogfood 进程与常驻实例是同一个持久身份；配对码拿回签发它的实例使用会被拒绝。

## 首版没有做的

- 界面建卡时同时记录任务关系、AI 起名回填，以及带图片建卡。
- 远端 ACP 聊天的实时更新、跨项目搜索的汇总（见「界面」一节的完整列表）。
- 改了显示名或换了发起方后用同一个键重发消息，会因来源行不同被判为幂等冲突（安全拒绝，不会重复投递）。
- 统一通知铃铛跨端聚合（L2）与跨设备 OS 弹窗/语音主控协同（L3）：当前仅通过独立状态流通道同步卡片未读交棒红点与已读熄灭（L1），通知铃铛与 OS 提醒仍只显示本机的。
- 远端看板的整板保存（列内重排与移列已改走所属实例的卡片动作命令）。
- 同源组其他成员的整板改由 hub 推送（给状态流加「附加观看的 workspace」），现在是浏览器侧轮询。自动移列由各成员自己的运行时负责，无须打开对应项目。
- 其他设备的卡的动作不叠乐观 overlay，行要等下一次读取才换分区。
- 跨实例的交互轴关系（来访实例给所属实例的卡发消息、移列、改需求）不投影：仍只在所属实例的来访记录与账本里。跨实例建卡的来源关系（10d58）已投影。
- 远端任务的完整关系图视图、顶栏常驻 PDV 面板与 PDV 勾选/脚本执行、以及可视化面板（直接关联任务预览弹窗与结案前只读 PDV 预检已支持跨实例转发；进 Done 仍走所属实例的权威门禁）。
- `task message-cancel` 等其余 CLI 子命令的 `--instance`。
- 任务执行权移交：由后续的「跨实例认领」承担，见 `docs/peer-kanban-instance-task-claim.md`（统一看板本身仍不移交执行权）。
- 版本不一致时的细粒度降级：协议号不同时只放行握手与项目目录，不按 procedure 逐个兼容。

## 验证

- 单元测试：`test/runtime/peer-kanban-instance-access/`。其中 `peer-kanban-instance-ingress-procedure-guard.test.ts` 逐个 procedure 验证「持最高档 grant 调用未登记的 procedure 被拒」，新增绕过基座守卫的 procedure 会在这里失败。
- 双实例集成测试：`test/integration/peer-kanban-instance-access-between-two-isolated-instances.integration.test.ts`。两个各有独立 HOME 与端口的真实 runtime，登记同名项目，覆盖配对、读、降档、写、CLI 与界面入口的幂等建卡、「接收新任务」开关、撤权、离线时的旧数据回落与撤权后的缓存删除。
- 手工验证跨实例功能时，两个实例都必须用独立 HOME（关系账本只追加、写进真实 HOME 删不掉），并清掉继承的 `KANBAN_*` 环境变量——尤其是 `KANBAN_AGENT_SESSION_PTY_HOST_SOCKET_PATH`，否则隔离实例会接到常驻实例的 PTY host。
