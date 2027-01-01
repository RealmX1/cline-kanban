# 原生热分身实测与接入

## 后续计划

研发顺序依据使用需求、依赖关系、实现风险和预期收益安排。Cache Hit 是每项热分身能力的验收条件。交付、Codex、跨 harness 三条工作线可以并行推进。交付等待期间可先做两项 P1，某个配置缺证时保留其他已经验证的能力。

| 优先级 | 工作线 | 已核实 | 剩余验收 |
| --- | --- | --- | --- |
| P0 | 交付 | 两项通用依赖已由消费方整合，主线、运行构建和现场观测分开核查 | 按授权核对上线后的真实控制端、版本拒因、慢目录恢复与自然首读，避免重复派发 |
| P1 | Codex | 压缩前固定上一完整轮，等父线程空闲后分叉，手动与自动均可复核 | 原前缀漂移未复现，保留反例。补未闭合内容及旧快照的订阅首读，保持 Hook 不等待模型 |
| P1 | Claude Code | 受管宿主只读观测、真实终端、独立工具、续接、单请求计量及子取消已在回环验证 | 核实真实订阅路由、有效权限、完整工具与历史缓存标记，做同配置父热对照和子首读 |
| P2 | Codex | 默认应用双叉有成功和失败样本。创建代次和两侧目录已能独立核对 | 定位目录漂移与升级反例，分别核对同源和两路首读，保持单分身独立 |
| P2 | Antigravity / Gemini | 原 ACP 路径首读为零。独立网关的初始化条件未满足 | 有不同的合法可用路径后，再验证历史、工具、续接与订阅首读 |
| P3 | Codex | 已定位并行工具结果落盘滞后，按调用 ID 核验后两版都保留正确结果 | 无受控停顿的活跃主会话仍需观测。前缀不稳时拒绝，不重放父调用，单独验证首读 |
| P4 | 各 harness | Codex 0.180 内置只读和 Claude 从默认工具收窄到 Read 已核实行为 | 对新增档位补相同配置的首读，继续按具体组合独立校验。实际授权以父会话为上限 |

### 共同验收条件

- 基础单分身、压缩后新回合、压缩前旧快照、同源配对和双首读分别验收。已确认[压缩后新回合配对](measurement-evidence/hot-fork-codex-post-compact-pairs.jsonl)，不可外推到旧快照。先对照[已知反例](measurement-evidence/hot-fork-codex-boundary-controls.jsonl)，只补缺失证据。
- 以子线程首个新增模型请求计算扣除公共前缀后的历史覆盖率和绝对冷读。保留热窗、容量、预算与身份校验。回环结果、相同缓存键、历史存在或后续热读不能替代首读计量。缺证时明确拒绝，禁止静默冷启动。
- 校准优先使用合成内容和隔离模型桩。需要真实计量时使用对应 coding agent 的订阅，先核实预算并列明请求数和最坏冷读成本。每个必要配置先测 3 组，确有必要最多 5 组，足以否定即停。现场观察不另发父请求保温，不用私有工作历史压测。

## 2027-01-01 新增对照与准入结论

以下全部是隔离环境中的合成任务。Codex 和 Claude 使用真实 CLI，模型回复与用量来自本机桩。**没有新增可走订阅热启动的配置。** 已证的基础单分身和关闭应用的完成轮配对继续独立可用。其他配置由 `queryHotFork` 返回原生证据或缺证原因，不能用版本号跨档推断。运行中的父任务未参与压测。

### Codex 压缩与并行工具

- [固定已完成轮，父压缩完成并空闲后再派生](measurement-evidence/hot-fork-codex-fixed-boundary.jsonl)。控制端 0.172.0 和 0.180.0 各做 3 组手动、3 组自动压缩。合成父工具先完成，已有原始转录、末请求、轮次和代次。PreCompact 的 HTTP 应答完成后只记录事件，PostCompact 核对相同压缩 ID 和触发类型。等父线程空闲后按原 lastTurnId 分叉。12 组都保持父输入、回答、原工具及其结果、系统前缀和非空缓存键，排除自动压缩后新输入。创建时无模型请求，子工具执行一次，续接成功，未新增父 Hook。
- HTTP 收到请求至响应写完用时 0.202–0.713 ms，Pre 到 Post 通知间隔 327.2–558.4 ms，至观测到空闲 437.4–1,968.8 ms，此后原生分叉另用 19.6–92.9 ms。分叉耗时在父压缩之外。三种时间来自接收端，不能推导零调度成本。旧方案的不分叉对照见下方压缩时间表。另补 0.172 自动压缩原方案 1 组、0.172 → 0.180 续接双叉 3 组，均未再现旧漂移。旧失败没有保存差异字段，根因仍未知。新增诊断只留邻项结构、摘要、长度、换序和原始转录中的位置。
- [并行工具写入时序](measurement-evidence/hot-fork-codex-tool-commit-audit.jsonl)。两版各用串行响应、同一响应并行两种场景对照一次。第二个合成工具被测试闸门保持在途。控制端显示第一个命令完成时，两个串行样本均已有对应原始结果，两个并行样本却只有调用。1,100 ms 后并行结果也已写入。四组在可复核截点均保留首个结果。下方的原始失败是**过早分叉**的反例。
- [按原调用 ID 核验实际写入](measurement-evidence/hot-fork-codex-parallel-results.jsonl)。两版各 3 组，每组分别在零返回、部分返回时捕获。部分返回从首次观察完成项到结果写入并二次核实需 254.7–418.6 ms。分叉前后须保持同一活动轮、调用顺序、参数、结果 ID 和转录摘要，子首请求的真实结果再与父最终请求逐项对照。6 组均只在父侧执行各命令一次，12 个子会话独立调用工具并可续接。此等待限于合成实验，不在生产 Hook 或主会话锁中执行。未返回的工具在子历史中仍显示中止。尚缺在途、跨压缩的订阅首读，以及自动压缩当轮未闭合内容的完整捕获，生产继续分别拒绝。
- [默认应用双分身](measurement-evidence/hot-fork-codex-default-pair.jsonl)。未登录回环两版均无官方应用目录。另用原生登录取得真实目录，模型仍走回环。0.180 三次中两次完整通过，一次回复联合断言失败，未留存具体子项。0.172 一次在首发时目录不一致，一次预检通过且两侧各读出独立值，另一侧关闭后的续接遇到目录漂移。现在交付默认应用实验配对前先同时核对两侧声明，失败回收两侧，发送前仍各自复核。预检无法保证后续两路同时发送或同时命中。默认应用单分身继续按原条件核验。
- [0.180 内置工具只读切换](measurement-evidence/hot-fork-codex-0.180.0-readonly.jsonl)共 3 组。父 workspaceWrite / on-request，子 readOnly / never。原历史、截止点前系统指导、工具声明和缓存键一致，截止点后多两项，完整指导有差异。实际读文件成功，写入失败，仍能续接。0.172 的订阅只读证明继续只适用于原校准档。

### Claude Code 受管来源与工具组合

`observeClaudeTaskParent(manager, conversationSessionId, signal?)` 从服务端终端管理器取得本次活进程的启动证据。只读入口会检查 PID、启动代次、真实可执行路径与文件版本、Hook 原生身份、有效历史主干、末助手消息和自然时间锚点。取证前后复查归属和转录文件。重启接回但缺原启动证据、无法核实的分段、截断、未完成工具、重复或不完整用量都不签发来源。返回 `evidence_only`，其中 `boundary.turnId` 是末助手消息 UUID，`transcriptDigest` 覆盖有序角色和完整消息。版本取末消息报告，模型实值与启动别名单列。启动模式、转录最近报告模式和工具选项摘要均不能证明当前有效授权。该入口不派发、不读取登录秘密，不将实际宿主引用放入对外会话摘要。

[受管 TUI、打包 Hook 与 SDK 固定消息](measurement-evidence/hot-fork-claude-managed.jsonl)。2.1.331，SDK 0.2.132，Sonnet 4.6。隔离终端使用本仓启动器、真实进程和打包 Hook，回环接收器只接收该合成父会话事件。打印子进程两组系统提示均不同，留有分块诊断的一组仅计费头块不同。改用独立子 TUI 的四组均有相同系统提示、首条消息和 13 项工具声明。后三组额外验证完整历史去掉 cache_control 才一致，取消挂起中的子请求后连接断开，父会话仍可读取，边界未变。每组子线程都实际 Read、续接且没有向父端投递事件。首次启动遇到默认绕权提示，未确认也未发出请求，后续统一显式按逐工具询问启动。

[打印模式独立 Hook](measurement-evidence/hot-fork-claude-print-hooks.jsonl)使用隔离的父子记录文件。原生直接分叉和 SDK 固定末消息双叉各 3 组。父子工具 ID 与结果逐项匹配，兄弟值不串线。SDK 复制时不推理。计量按助手消息的请求 ID 去重，先排除完整父前缀，新增输入为普通输入、写缓存、读缓存三者之和。脚本注入不同的合成数值逐请求核对。[收窄到 Read](measurement-evidence/hot-fork-claude-print-restricted.jsonl)另测 3 组，父 12 项声明变为子 1 项，实际 Read 成功，模型尝试未声明的 Write 得到错误且文件未创建。不能外推任意组合、真实订阅或完整用户插件配置。

[裸命令与并行工具复验](measurement-evidence/hot-fork-claude-parallel.jsonl)。按真实默认启动传入裸命令 `claude`，只按该次 PTY 的 PATH 和工作目录定位启动程序。前三组在启动前核实执行文件。为避免影响重启和 Stop 时序，后两组保留原 PTY 命令，文件核验与启动并行，读取证据时再复核同一启动环境。五个受管父会话均在同一响应并行执行两次 Read，再按末消息零请求固定快照。子 TUI 均继承两项结果，独立读取第三个文件，续接并在新请求挂起时取消。五次都观察到启动参数为默认而转录报告 auto。基础观测继续只提供证据，不以任何一项代替当前授权。

单沿 parentUuid 回溯会漏掉并行兄弟的结果。现在只将已绑定文件的记录交给 SDK 的只读 SessionStore 解析，按主干核实目录、角色和工具 ID，允许同一次响应的多个内容块与其工具结果交错。输入计量必须相同，未结束响应的累计输出只取最后一次，冲突拒绝。同一文件句柄先扫描结构，按活跃父链计算压缩代次，排除已撤回分支的压缩。再按有效边界把原始记录交给 SDK，遇到嵌套保留段时保留祖先。整份记录不受通用读取器的 32 MiB 显示窗口限制，单行原始记录上限 8 MiB。手动压缩后没有新请求、未验证的跨文件续接、最新本地报错都不能证明父热度。历史中的本地报错不记作模型请求。通过原生摘要明确登记的迁移来源目录和本机等价路径可核对。

### 计量与复现

上述 Codex 试验为固定截点与续接 167、工具时序 50、并行核验 72、默认应用 52、只读 33，共 374 个本地请求。额外 4 个 Codex 本地请求用于隔离取样和跨目录对照。Claude 为结构诊断 9、打印模式 45、受管终端 33、收窄工具 24、并行裁剪诊断 2、裸命令复验 30，共 143 个本地请求。结构诊断只做样式确认，未计为独立达标组。所有数值只用于实验复核，外部计费模型请求为零。审核席另计。Antigravity 1.6.7 在仅允许本地网络的合成 HOME 测试 PTY 网关，既有消费者初始化状态未满足该入口的条款确认。没有代为确认，没有模型请求，未重做已否定的 ACP 订阅实验。

```sh
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-auto --defer-fork
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-parallel --committed-tools
node --import tsx scripts/measure-codex-hot-fork.mjs --read-only
node scripts/verify-managed-claude-hot-fork.mjs --child-terminal --parallel
node --import tsx scripts/verify-claude-hot-fork-loopback.mjs --hooks --inherit-tools --parent-tool --fixed
node --import tsx scripts/verify-claude-hot-fork-loopback.mjs --hooks --inherit-tools --parent-tool --restrict-child
```

另测独立 CLI 跨目录分叉。在跨 worktree 冒烟中，0.180 对未保存权限的旧记录拒绝显式跨目录 fork。改用同版完整保存的合成只读历史后仍拒绝。0.172 的独立旧夹具对照成功。保持原权限保护和原测试断言，不把此限制外推到同目录 thread/fork。

手动压缩改用 `--capture-manual`。Claude TUI 探针需要已打包的 Hook，移除 `--child-terminal` 可对照打印子进程。Codex 目录实验仅在本机原生登录条件下显式使用 `--task --native-tools --pair --catalog-login`，会联系真实目录服务，只允许回环模型。不能与订阅开关组合。

## 2027-01-01 受管截点复核

[24 组基础回环记录](measurement-evidence/hot-fork-codex-managed-boundaries.jsonl)。本节验证原生复制、身份、工具、缓存键和后续交互。使用本地模型桩，**不计为订阅首读命中**。真实首请求证据见下一节。

两个独立安装的 Codex 0.172.0、0.180.0 均由实际绑定的控制端与 TUI 启动，PATH 指向另一版本。使用看板任务指导、内置工具、关闭应用、合成工具文件和隔离的真实看板 Hook。下表为每版每种场景各 3 组完整的受管回环。另列失败样本和不分叉对照。表中时间为原生分叉等待，另列 Hook 接收端同步处理时间。

| 场景 | 组数 | 观测结果 | 分叉等待 |
| --- | ---: | --- | ---: |
| 手动压缩 | 6 | 截止上一完整轮，PostCompact 后才向子发送首条消息，完整保留父工具调用与结果 | 27–110.4 ms |
| 自动压缩 | 6 | 合成计量促使原生控制端在下一轮自动压缩。保留原轮，未混入新轮输入，临时子线程留出首发余量 | 31.7–113.7 ms |
| 父工具执行中 | 6 | 每组模拟两次先后返回的父 shell，分别在第一个、第二个调用未完成时捕获。两份子历史含 0、1 个已完成结果，未完成调用带相同调用 ID 和中止结果 | 14.3–81.9 ms |
| 同源直接双叉 | 6 | 已完成父工具轮只执行一次，两个子线程分别读取自己的随机文件，关闭一方后另一方可继续执行 | 42–132 ms |

- 12 次压缩的真实 Hook 逐次核对父线程、原生压缩轮和触发类型。接收端先应答，再异步分叉，压缩代次从 0 到 1。子首发前核对原转录字节前缀。36 个子首请求均保留父输入、工具声明和非空缓存键。0.172.0 需忽略消息及工具声明的传输编号，0.180.0 在这些样本中逐项一致。调用 ID、参数和结果不做归一化。
- 额外开发者消息出现在截点之后。抽查到空协作模式、延迟工具提示和在途中止提示。新探针拒绝未知消息、缺失的缓存键和键漂移，不以消息类别推断权限。早期记录只含追加条数，未记录具体类别。0.172.0 首组自动压缩还缺子首轮 ID、活动响应 ID 和当时是否闭合的单列标志，原记录保留空值，已有父子身份与截止轮。
- [不分叉对照、升级实验及失败记录](measurement-evidence/hot-fork-codex-boundary-controls.jsonl)揭示了三处限制。**不得由上述 24 组推导所有场景均能保留相同前缀。**
  - 0.172.0 的额外一次自动压缩中，分身输入下标 1 首次不同。旧探针未保留字段类别，无法进一步归因。同版本的手动压缩邻近复测通过。线上仍拒绝压缩前热分身。
  - 同一原生会话由 0.172.0 升至 0.180.0 后，双叉第一组通过，第二组在父输入下标 2 出现差异。停止该场景。配对只对本次启动创建、转录各段与宿主版本一致的已完成轮开放，并保留原有配置要求。基础单分身继续核验新一代自然请求。
  - 前表的两次工具来自连续两次模型响应。改为同一响应并行发出两次调用时，两版都复现控制端已显示一次完成、子历史仍无已返回结果。待返回项中止，父工具没有被重放。每版一次即停。0.180.0 未留存失败侧第二个子 ID，标为空。没有验证 custom_tool_call。线上不开放在途热分身、默认应用配对或显式双路热读。

[压缩后新回合同源对照](measurement-evidence/hot-fork-codex-post-compact-pairs.jsonl)单独检验另一个边界。两版各做 3 组手动、3 组自动压缩，从压缩完成后的正常父工具轮直接双叉，12 组均确认新一代的输入、末回复、工具调用、两侧身份与非空缓存键，两侧各自执行一次 shell，关闭一方后另一方可续接。此处使用仅供校准的原生入口，不靠合成热度签发生产资格。无需按压缩代次设硬上限，线上仍须核对当代最近的自然计量。不能从这里推断压缩前快照可续用或两路均热。

### 压缩时间对照

在相同的合成启动条件下，比较两次 Hook 到达接收端的间隔。下表每格为 3 组的中位数，单位为毫秒。发出 HTTP 应答后执行同步分叉准备花了 0.685–2.648 ms，这个数不能代表主会话的新增等待。

| 控制端 | 触发 | 不分叉 | 分叉 | 观测差值 |
| --- | --- | ---: | ---: | ---: |
| 0.172.0 | 手动 | 288.8 | 692.2 | +403.4 |
| 0.172.0 | 自动 | 266.3 | 471.1 | +204.8 |
| 0.180.0 | 手动 | 301.9 | 351.2 | +49.3 |
| 0.180.0 | 自动 | 293.1 | 436.3 | +143.2 |

对照沿用两个真实 Hook 和相同类型的父轮，取消分叉，仍让主会话正常压缩。各组独立启动，受运行时段、Hook 进程开销、机器负载和调度影响。差值是观察到的差异，不能完全归因为快照。上述结果不足以承诺对主线无影响。

### 计量口径与复现

- 24 组主记录共 270 个本地桩请求，其中 48 个在初始轮之后另行统计。12 组不分叉对照共 90 个。另有两次成功的邻近和升级对照共 20 个、12 组压缩后双叉共 144 个、[早期补证和准备记录](measurement-evidence/hot-fork-loopback-setup.jsonl)中 Codex 7 组共 80 个。按不同父身份合计 57 组完整 Codex 实验，共 604 个本地请求。准备记录只用于核对请求数，不重复计入主表。另有 4 个反例和一次在途探针调试未统一输出总量，未并入该计数。调试时误取了辅助响应，已改为按原生响应 ID 找到父末请求。无真实模型压测或额外父保温请求。
- [Claude Code 2.1.331、SDK 0.2.132 的 Read 配对](measurement-evidence/hot-fork-claude-read-pair.jsonl)在父轮先完成一次 Read 后固定末消息。三组均零推理双叉，合计 27 个桩请求。子首请求与父自然续接均有相同的四条历史消息，含父工具和结果。每份子会话独立读不同文件，按调用 ID 核对结果，用同一子 ID 重新启动 CLI 续接。系统和工具声明相同。最初的用户请求使用带 cache_control 的块，续接改为同文字符串。此前另做三组无父工具的回环，共 24 个本地请求。没有 Claude 订阅首读证明。

以下是隔离探针命令索引。并行工具、跨版本配对和压缩前在已有反例的设置下可能以断言失败退出。复现使用独立构建的本树 Hook，设置 `KANBAN_HOT_FORK_TEST_HOOK_BUNDLE`，用 `KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY` 和 `KANBAN_HOT_FORK_ALTERNATE_PATH_BINARY` 指向两版真实二进制，互换后重跑。受管脚本每次只选一个场景，均禁止带订阅开关。

```bash
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-manual
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-auto
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-in-flight
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --pair
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-manual --without-fork
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-auto --without-fork
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --capture-parallel
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --pair --upgrade
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --pair --compact-manual
node --import tsx scripts/measure-managed-codex-hot-fork.mjs --task --pair --compact-auto
node --import tsx scripts/verify-claude-hot-fork-loopback.mjs --fixed --parent-tool
```

## 续验（2026-12-31）

受管版本取自启动时实际解析的二进制、持久端点和同一 socket 的握手。PATH 曾指向 0.172.0，交接后已指向 0.180.0。始终用两个独立安装的绝对路径回归。旧版会话头可保留创建版本。升级续接只接纳本次启动后的新轮。绑定缺失、控制握手缺失或与启动版本冲突时在分叉前拒绝。旧端点可缺启动时的可选版本探测值，这时仍需持久化的启动描述、同代宿主目录、已加载线程与此连接的实际握手。启动版本不决定准入。受管路径实际核对活动线程、计量来源、模型、路由、服务档、工作目录、指导、权限、工具以及首发边界。能力查询的 `calibration.measuredVersion` 记录样本版本。协议相同可以复用校准条件，每个新分身仍按首个新增请求单独判断，不能把兼容性判断记作一次命中。

### 受管订阅

Codex 0.180.0，gpt-6.3-astra xhigh，ChatGPT，默认应用，470 个工具名的目录摘要，受管 TUI 与真实 Hook CLI。使用合成任务指导、独立目录、随机标记和隔离 HTTP 接收端。三组独立父历史中，第一组父末轮含本地 shell，另两组父末轮仅文本。每个子分身首轮都调用一次独立 shell，核对父、子身份和标记，父 Hook 无新增活动。第一组另做一次子续接。所有空历史、前后父对照只用于校准。没有使用用户的私有工作历史、生产任务或额外保温请求。

| 组 | 子首请求缓存读取 / 输入 | 冷读 | 扣除公共前缀后覆盖 | 捕获等待 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 37193 / 37301 | 108 | 99.9879% | 40 ms |
| 2 | 40075 / 40160 | 85 | 99.9891% | 30 ms |
| 3 | 46745 / 46830 | 85 | 99.9912% | 41 ms |

[脱敏逐请求计量](measurement-evidence/hot-fork-codex-managed-apps.jsonl)的空历史上界为 12,471。首轮实验在首个种子完成后等待应用目录超时，未创建子线程。用零模型请求的启动探针复核工具目录与基线一致后复用该空历史。两段合计 19 个可归属主请求，736,692 输入、480 输出 tokens，含上述未完成组。计划上限为 20 个主请求和 4 个可能的辅助标题请求，按 64k 输入、2k 输出估算合计 1,536,000 输入、48,000 输出 tokens。辅助请求无独立计量，不能用主请求读数推算套餐消耗。

这三组真实订阅走隔离校准入口，均为未压缩父历史。另一次[应用声明核验](measurement-evidence/hot-fork-codex-apps-catalog.jsonl)在两个版本上各开两个原生线程，仅查询注册目录，不发模型请求。完整声明摘要是在这次核验中补取的，原订阅样本只记录了名称摘要。生产入口的受管绑定、首次发送、审批、取消及回收另用原生回环和集成测试验证。没有拿回环用量、配对的第二份读数或压缩后的合成用量补充订阅命中数。

### 运行边界

- 配置校准匹配实际计量字段来源、模型、路由、有效工具目录摘要、权限和启动指导。新版回合记录可省略协作模式，实际应用的线程设置仍必须明确为 default。仅接受明确关闭应用或唯一官方应用目录，不接受未知 MCP。计量字段来源与官方目录分别核验，两个版本都能识别同一远端目录。工具名或完整声明摘要偏离校准时，要求先在同一父线程、同一宿主、同一压缩代次和相同声明下观察到目录，再独立确认该观察之后的另一条自然请求。用那次完整输入量作为额外上界。目录变化前及首次就绪前的小请求不能充当证据。实际工具声明（含参数）仅保存摘要，分身与父线程必须一致。父来源先核验转录，再对工具目录发起一次查询。缺失或未启动时直接拒绝。明确返回正在启动时立即结束本次观测。尚无回复的单次 RPC 以热窗剩余时间为限，最短 1 秒、最长 4 秒，允许宿主先交还扫表执行权。超时或启动未完成时，热窗内用 `ParentNotReadyError` 交给后续扫描，已冷则返回 `cache_expired`。已就绪的过期来源仍能读取元数据。只有子线程对明确处于启动中的服务做有限退避。分身首发前再核对工具、绑定、末轮、压缩代次、响应 ID 和计量。调用者的时限、Stop 和已过期热窗优先。
- 受管父转录按块读取并逐行核验。单条 JSONL 记录最多 8 MiB，按 UTF-8 原始字节计，不计行末 LF。会话头、有效分页祖先和未换行的尾部也受同一限制。超限在拼接或解码前返回 `history_record_too_large`，不会跳过记录或提交分身。此限制不累计整轮和整份文件的大小。一次只保留未完成行与必要的归属证据，读取前后核对文件身份、大小与修改时间。分页沿用原生历史读取器验证祖先、字节边界和累计记录数。分片祖先未核实、尾行不完整或读取期间变化时拒绝。单个任务绑定只复用物理版本未变时的无正文结果。33,762,163 字节合成转录三次首读 529–815 ms，复核 3–7 ms，仅反映本机本次观测。压缩失效前代计量，压缩后须有新单请求、同一次 token_count、真实窗口与完成回执。只有压缩而没有后续模型请求不算热源。
- 样本长度和单轮请求数只用于描述实测。诊断回归包含超过 8 MiB、251 请求和 378,383 输入 tokens 的合成边界。该规模未做真实订阅压测。有效来源仍需有 60 秒内的自然计量、扣除公共前缀后至少 90% 热读，窗口能容纳父末请求输入、输出及 8,192 tokens 余量。公共前缀保守取同类样本基线加实际看板指导的 UTF-8 字节数，与空历史及所需的独立自然上界取较大值。新压缩代的首请求可能尚未读热，大工具返回也可能降低自然覆盖率。能核验计量不保证本次能启动，低于门槛的来源仍被拒绝，不用人为请求补热。业务预算、试点开关和反思触发仍由调用方决定。
- [压缩后回环](measurement-evidence/hot-fork-codex-recovery.jsonl)在两个受管 TUI 版本均覆盖手动与自动压缩。自动场景会先于 turn_context 写入压缩用量，只有 compacted 后的独立请求才能证明新来源。窗口取原生计量与明确配置中较小值。父自动压缩阈值低于末请求输入、输出加余量的总和时，仅在临时子分支设置必要阈值，不超过真实窗口，不调整模型容量或父配置。两版原阈值 30,000，子阈值 50,203，窗口 258,400。首轮均未再压缩，父 Hook 零新增。`--task --compact-auto` 和 `--task --compact-manual` 可以复核。

### 接近实际容量时的首发保护

同一启动配置声明窗口 872,000、压缩阈值 600,000。隔离控制端 0.180.0 实际报告可用窗口 828,400，合成计量 610,000 时，原样继承阈值会压缩，仅临时分身设为 618,197 则保留历史。0.172.0 在同一隔离路由只报告 258,400，配置数字不能替代生效容量。没有扩大父窗口或任何模型预算。

可用窗口本身也未必能全部用于热读。隔离探针把阈值提高到可用窗口后，两个版本在 258,400 窗口下均能保留 244,000 输入的历史，244,799 输入加 5 输出已强制压缩。828,400 窗口的对应记录为 784,000 与 784,799。当前已校准模型的计量窗口为标称容量的 95%，原生强制压缩发生在标称容量约 90% 附近。通用层将可用窗口乘以 90/95 作为实测保护线，首发时还计入新增文本的 UTF-8 字节上界。此比例是两档回环的保守估计，不能解释为服务端的固定承诺。阈值覆盖只验证了隔离回环中的历史保留，未另测订阅热读。

### 捕获与配对

[隔离回环原件](measurement-evidence/hot-fork-codex-boundaries-compat.jsonl)记录了 0.172.0 和 0.180.0。刻意把测试 PATH 切到另一版本，两版均按实际绑定启动。断连后子回合仍 active，子终端数为 1。同代清理后子线程 idle、终端归零，父线程 idle、终端为零。使用本树独立打包的 Hook 复核。另一次直接加载 TypeScript 源码时 0.172.0 的 Stop Hook 超过原生 8 秒时限，本次没有调整超时。

| 观察 | 结果与适用范围 |
| --- | --- |
| 同一个已完成轮的直接双分叉、固定持久种子再分叉 | 两版各 3 组。创建期间零模型请求，4 个子线程各调用一次独立工具并续接。两路的输入内容投影、工具和系统指导一致，种子路线改变了缓存键。0.172.0 的部分消息传输 ID 不同。 |
| 受管双分身 | 两版均使用看板启动指导和隔离回环，两个临时子线程收到相同内容前缀，实跑两个独立 shell，关闭一方后其兄弟可续接。没有新增父 Hook。不能据此声称两个分身的首读都热。 |
| 父工具在途 | 首个与第二个工具分别只执行一次。两次分叉分别保留 0、1 个返回，在途项显示 aborted。没有对子请求重放未完成的父工具。 |
| PreCompact 立即返回，未固定父轮 | 0.180.0 第二次手动压缩已丢失父工具结果。即使 fork 回执早于 PostCompact 也无法归因。已停止这组无截止点的尝试。 |
| PreCompact 指定最后已完成轮 | 两版各 3 次自动及 3 次手动。接收端同步新增 0.21–0.98 ms，原生回执在 15.7–176.4 ms 后到达。12 次均保留截止点内容，子首轮均未再次压缩。另做四次反向测试，等到 PostCompact 后才调用带 lastTurnId 的 fork，仍可读取指定轮。 |

上述压缩结果使用隔离 app-server 和真实 Hook，计时只覆盖本地接收端到返回，不含 Hook 进程启动和网络。测试用人造计量触发实际自动压缩，只证实上一已完成轮。旧实验在继承过紧压缩阈值时出现 6/6 子线程再次压缩。尚无证据把当前轮尚未返回的内容、完成后的缓存热度或新一代来源映射到该快照，故生产 preCompact 和 inFlight 仍明确缺证。运行时没有挂接新 Hook，没有等待模型、阻止或重试父压缩。

### Claude Code 与 Antigravity

- [Claude Code 2.1.331 隔离测试](measurement-evidence/hot-fork-claude-isolated.jsonl)使用 Sonnet 4.6 回环。原生 resume + fork-session 实测 Read 单工具及 bare 默认声明。SDK forkSession 用父末消息 UUID 固定同源双份，3 组均在零推理下完成复制，校验历史和独立 ID。每个子线程实读文件、独立续接，父历史未见子结果。未登录本机 Claude 订阅，生产热读缺证。
- [Antigravity 1.6.7 计量](measurement-evidence/hot-fork-agy-1.6.7.jsonl)使用 Gemini Neon XHigh。ACP 通过能力握手和零推理分叉。嵌入式 stream-json 按最终 result.response 校验正确随机值，独立子数据库，空历史输入 12,436，父前后读取 42,447 / 44,796 和 42,749 / 45,093，子首请求 0 / 45,094。首组有效未命中即停，未启用额外积分。预算 13 个请求，按全冷 832,000 输入、26,000 输出估算。实际 5 个主请求、191,921 输入、443 输出。没有再花费请求测试该冷分身工具和续接。

## 2026-12-23 首轮实测

Codex 0.172.0、gpt-6.3-astra xhigh、ChatGPT 订阅共 20 个有首请求计量的独立分身。前三档在分身首请求回读随机标记，每档另取一个分身使用工具并续接。受管 TUI 各档首轮即用 shell，取首次发往模型的请求计量。捕获只复制原生历史。入口由调用者显式调用，不自动触发。

| 版本、模型与路径 | 首请求缓存读取 / 总输入 | 冷读 tokens | 证据 |
| --- | --- | --- | --- |
| Codex 0.172.0，gpt-6.3-astra xhigh，内置工具 + fixture_read | 46426/46477，46426/46478，46428/46479 | 51，52，51 | [动态工具](measurement-evidence/hot-fork-codex-0.172.0.jsonl) |
| 同上，只用内置工具，workspace-write → workspace-write | 46374/46425，46370/46422，46375/46428 | 51，52，53 | [shell 读文件](measurement-evidence/hot-fork-codex-0.172.0-builtin.jsonl) |
| 同上，只用内置工具，workspace-write → read-only | 46360/46577，46365/46585，46359/46576 | 217，220，217 | [只读](measurement-evidence/hot-fork-codex-0.172.0-readonly.jsonl) |
| 同版本受管 TUI，全权限，默认指导 | 41481/41542，41484/41545，41482/41543 | 61，61，61 | [原生启动](measurement-evidence/hot-fork-codex-0.172.0-managed.jsonl) |
| 同版本受管 TUI，全权限，注入标准看板指导和合成关系 | 42423/42484，42418/42479，42417/42478 | 61，61，61 | [任务配置](measurement-evidence/hot-fork-codex-0.172.0-task.jsonl) |
| 同一任务配置，通过 2875a 可调用的入口补验 | 42415/42476 | 61 | [准入、工具、去重与续接](measurement-evidence/hot-fork-codex-0.172.0-verified.jsonl) |
| 受管 TUI，默认原生应用，父末轮用工具 | 29115/29201，43128/51901 | 86，8773 | [第二组对照无效](measurement-evidence/hot-fork-codex-0.172.0-native.jsonl) |
| 同档，补足两组有效对照 | 59778/59863，41041/41122 | 85，81 | [不同输入规模](measurement-evidence/hot-fork-codex-0.172.0-controls.jsonl) |
| Antigravity 1.6.2，Gemini Neon XHigh，stream-json + ACP | 0/44910 | 44910 | [首组即停](measurement-evidence/hot-fork-agy-1.6.2.jsonl) |
| Claude Code 2.1.331，Sonnet 4.6 合成回环，bare | 无订阅计量 | 未知 | 原生登录检查未登录 |

12 月 23 日这一轮共 126 个有独立计量的订阅主模型请求，输入 5,260,409 tokens，输出 3,498 tokens。不含回环、评审、其他卡及没有可归属主回合用量的辅助请求。回环曾观察到 TUI 自动生成标题，实际订阅侧的辅助用量未知。另一次 TUI 空基线在服务档位检查时停止，未取得合格计量且未分叉。初始三档 Codex 预算各 17 个请求，Antigravity 13 个，受管默认档含上述基线最多 18 个，任务指导档 17 个，最后复用同配置空基线验证公开入口 6 个。默认应用档含一个在创建子线程后、首请求前因工具仍在连接而停止的样本，共五次独立父历史、四个分身首请求，29 个有计量的主请求。最终预算含可能的标题请求共 36 次。预算按每请求 64k 输入、2k 输出估算，实际计量不等同套餐额度。

受管实验用仓库控制宿主启动原生 Codex TUI，运行正式 hook CLI。任务、历史、工作目录与关系均为合成数据，由隔离 HTTP 接收端提供父身份和交棒记录。父摘要由实验组装，未在用户真实任务中做压测。显式关闭外部插件及应用的 7 次有工具的分身首请求均只有 61 个冷读 tokens。每次子脚本只运行一次，写入自己的原生 ID，看板父身份不在子 shell，父 hook 新增事件为零。捕获新增等待 11–31ms，不含模型。没有为正在工作的父会话发送保温请求。

**不覆盖所有生产任务。** 使用 TUI 默认应用时，先以[同配置空历史](measurement-evidence/hot-fork-codex-0.172.0-starting.jsonl)建立 14,883 tokens 上界。第 2 个分身虽然回忆正确，但父工具返回后输入大幅增加，前置父净热读率约 80.5%（子覆盖约 80.9%），后置约 76.3%，首轮归因缺证。正式入口要求父净热度至少 90%，会在提交前拒绝。其余 3 个合格样本分别冷读 86、85、81 tokens。不能将历史样本的百分比解释成生产命中概率。校准时父、子各执行一次本地标记脚本，核对同一工具目录，未调用外部应用。首轮实验中目录仍在连接时最多等待约 15 秒（续验改为最多 30 秒，外部取消和单个 RPC 另有时限），等待发生在首发前，不在压缩 hook 内。上表捕获时间不含这部分等待。

- Codex 的标准路由为同一活动 app-server，隔离 HOME 与 cwd，未加载私有工作历史，早期显式隔离档关闭插件和 apps，默认应用档另列。前三档父策略为 workspace-write、on-request。只读子策略为 read-only、never，内置 shell 实读成功，回环指令下实际写文件失败。不能把这个结论外推至自定义工具。真实缓存校准不注入测试 hook。
- Antigravity 第一组在隔离 HOME 后 ACP 要求认证，未发子请求。第二组保留原生登录 HOME，显式隔离数据目录，关闭额外积分。父对照读取 42322/44644 和 42595/44900，独立子 ID、独立数据库和零读取均有证据。该次回读校验检查了 step 而非最终 result.response，故历史完整性未知。已修正后续探针，未重发。此样本保留零读取观察，缓存归因标记 unknown。
- Claude 裸 CLI 以原生 resume + fork-session 创建独立身份。父、子及子续接都保留合成标记和 Read 定义，真实 Read 返回的随机值只出现在子历史。未测试交互式 scratchpad、生产插件和真实缓存。
- [旧版本对照](agent-session-fork-prompt-cache-investigation-final-report.md#本轮结果)单列。Codex 0.166.0 Sol max 临时分支有六次命中，普通持久化十二次未越过公共上界。Claude 2.1.323 Opus/Sonnet 5.5 各一次缺后置对照。agy 1.5.9/1.5.10 Argon、Hydrogen 原生有冷读，前缀改写方案仍缺完整同版本对照。不启用旧补丁或实验中继。

## 能力边界

| 能力 | Codex 当前配置 | Claude 当前配置 | Antigravity 当前配置 |
| --- | --- | --- | --- |
| 父历史、独立工具、续接 | 同一宿主进程内通过 | 受管 TUI 和打印模式回环通过，可按子会话 ID 续接 | 1.6.7 已核对独立身份、数据库和历史标记，工具及续接缺证 |
| 首请求热读 | 完成轮临时分支通过 | 缺证 | 1.6.7 未命中，1.6.2 缺证 |
| 只读、指定组合 | 0.172 内置只读通过，0.180 仅行为实测，任意组合缺证 | 收窄到 Read 已实测，权限变化后热读缺证 | 缺证 |
| 同源配对、在途、压缩前 | 无应用看板档可核实已完成轮同源，默认应用配对、压缩前及在途热读缺证 | SDK 同源双快照回环通过，订阅缺证 | 缺证 |
| 进程重启后恢复 | 临时线程不支持 | 未验证 | 未验证 |

12 月 23 日初测中，Codex 直接双 fork 和持久种子再双 fork 都没有在创建时调用模型。按子请求标记定位，直接双 fork 除 message ID 外前缀相同，原始 ID 不同。最初持久种子未传完整启动参数，观察到工具声明差异。对齐启动参数后，种子双分支与直接分支的内容投影、工具、指令一致，种子路径的缓存键仍与直接路径不同，两种路径各抽一个分身续接，都能调用动态工具。不据此承诺同源或借兄弟热读推断首请求命中。临时种子二次 fork 的旧交接记录 9/9 拒绝。单次 sample 在工具调用场景不提供同等执行能力。

真实 0.172.0 hook + 回环服务中，父工具分两步各执行一次。两个截止点分别保留零个及一个结果，在途项带 aborted。主动压缩的 PreCompact 内只等原生 fork 回执，500ms 截止，成功样本新增等待约 7.8ms（[回环记录](measurement-evidence/hot-fork-boundaries.jsonl)）。PostCompact 后启动子轮，保留两个先前结果。自动压缩复用 [2875a 交接摘要](measurement-evidence/hot-fork-2875a-reuse.jsonl)的三组真实 hook 数据，双建等待 13/21/17ms，默认阈值下 6/6 子首轮二次压缩，子阈值有余量时等待 15/23/15ms，6/6 保留旧回复。时间均为回环接收端的新增等待。未测完整 Kanban 生产链路，也不改变主会话压缩策略。通用分身本身不改变生产白名单。项目选配 PreCompact Hook、空闲压缩恢复、上游边界读取及拒绝原因映射由 2875a 负责。d58e92280 原基线这两处启动策略仍有旧版条件，须结合对方的协议能力接线验证；本库不会启用试点。压缩开始信号本身不能证明可以使用压缩前热分身。

本机实测断开控制连接不会自动停掉子回合。回环断连时子线程 active 且有一个后台终端，同代端点核对成功后仅中断已知子回合、清理子后台终端，子线程恢复 idle，父终端数保持零。端口桩还覆盖了中断请求在途断连、已收到中断回执后等待 idle 时断连、第二份分身回执丢失以及旧启动描述的重连握手。已确认的中断不重发。重连不能确认同一代端点、临时身份或回合 ID 时，返回 HotForkUnconfirmedError 并保留未确认记录，不推测父线程或重发。重启后只读原记录，不重建临时分身。

## 2875a 调用约定

入口为 [src/hot-fork/index.ts](../src/hot-fork/index.ts)。上层提供通过任务归属、执行资格、Stop 和反思来源校验的最新摘要及独立子交互处理器。库从当前原生端点与转录取观测。不要从浏览器接收用户自填的端点、权限或计量。

```ts
const binding = createCodexTaskForkBinding({
    workspaceId, conversationSessionId, directory, signal,
    readSummary, handleChildRequest,
});
const current = await binding.read();
if (!current) return;
const requested: Capability[] = ["tools", "continue"];
const capability = requireMeasuredParent(current.observation, requested);
await withCodexTaskHotFork(binding, requestKey, requested, async child => {
    // child.snapshot 记录父子原生 ID、父轮、压缩代次、等待、权限、配置及能力证据。
    const first = await child.send("first", message);
    if (first.read && first.read.coverage >= 0.9 && needsMore) {
        await child.send("more", followup);
    }
});
const stored = await readHotForkResult(binding, requestKey, "first");
```

- `HotForkRejection` 提供稳定的 code 与具体 detail。兼容文案仅供显示，消费端应按 code 分类，不能依赖历史文案捕获新增的单条超限。宿主握手冲突为 host_version_mismatch，绑定及阈值漂移为 source_changed，计量无效为 parent_usage_unavailable，目录缺少同源上界或热读不足为 parent_cache_unverified，热窗耗尽为 cache_expired，工具目录变化为 tool_profile_changed，原生容量不足为 window_too_small，单条记录超限为 history_record_too_large，请求能力无法满足为 capability_unavailable。子目录单次控制连接超时或内部 30 秒期限耗尽为 tool_profile_timeout。调用方的时限、外部停止与父热窗另行区分。未校准工具、启动指导、订阅路由分别为 tools_not_measured、guidance_not_measured 和 route_not_measured。外部 Stop、调用方超时、原生 RPC 异常和可重试的 ParentNotReadyError 独立处理。已就绪工具的过期来源仍能读取观测，资格检查禁止发送。
- `queryHotFork(config)` 按配置返回 admission。check_parent 允许继续核验父来源。evidence_only 仅有原生行为或未命中记录，unmeasured 表示没有匹配的实测配置。Claude Read 档需提供实际工具声明摘要，不能仅填工具名。`requireMeasuredParent` 成功返回 ready。分身首发时重新核验父自然热度和工具目录上界，读取覆盖率采用两次核验中较大的公共前缀。
- `requireMeasuredParent` 另查本次真实权限、输入规模、自然热度与剩余窗口。缺失或不一致会返回空值或抛出具体错误。缺证不得改走无历史启动。只读仅适用于此前实测的内置工具 workspace-write 分支。指定任意工具组合、在途、压缩前仍拒绝。调用配对接口前单独检查 pair。配对另需宿主从转录核实 `createdThisLaunch`。只有本次启动创建、关闭应用且带标准任务指导的实测受管档可核实双分身截止点。默认应用配对已实测但存在目录漂移及回复校验失败，仍不开放。所有两路同时首读命中的 pairedCache 均缺证，显式同时要求 pair 和 cache 会拒绝。单次分身仍执行自身的热度检查。
- `withCodexTaskHotForkPair(binding, [leftKey, rightKey], requested, async (left, right) => …)` 使用两个独立的捕获键，在同一连接上并行指定相同 lastTurnId。快照中的 historyFingerprint 是完整有效转录的 SHA-256，可供 2875a 比较。两边的身份、父轮、代次、响应 ID、转录摘要与配置必须可复核，首发前再次验证。只在两个快照都通过时调用消费方。单边失败会清理另一边，停止与超时只按子线程和子回合 ID 生效。两个分身独立报告 read、requests 与结果位置。
- 首发准备失败或超时会清理当前子线程，父暂未就绪与操作键已用除外。另一侧仍可独立决定是否发送。调用方仍应在 finally 中关闭所持分身。read.publicUpper 保存实际扣除的公共前缀上界，快照 publicUpper 保留捕获时下限，read.targetInput 保存对应的父输入量。读回核对首请求、快照和复算结果。过渡格式只在回复中保存上界，按父用量和回复复算。更早格式没有完整计量或父用量时只能读取模型结果。父计量重放、续接轮和发生过压缩的结果不得携带首读证明。
- 同源只覆盖父历史至指定轮末回复。升级实测用 0.172.0 建会话、0.180.0 续接同一 ID，分别核对父输入、子历史正文、调用关联和工具声明。分支会重建 message 和 additional_tools 的传输 ID。曾观察到整段指导或前缀比较不一致，额外试验在新会话也看到父末回复之后附加开发者消息。保留这些差异，不能保证两路完整模型输入逐字相同或两个首请求都命中。临时线程不提供 thread/turns/list，线上依赖捕获前后的父转录和原生截止点，真实子前缀只在隔离回环中比较。
- `createCodexTaskForkBinding` 用持久启动描述核对端点和进程代次，以握手核对当前版本。检查已加载的空闲主线程、真实 ChatGPT 路由、受支持工具集、系统指导与启动记录匹配。受管档从 Codex TUI 当前轮取证，要求实际生效的默认协作模式、danger-full-access、never、服务档 default。隔离回环可以验证协议，不会成为订阅校准。可用配置及其证据由 queryHotFork 查询。
- 按原生转录单条 token_usage_record 与 token_count.last_token_usage 对照，保留完整历史的压缩代次。手动压缩后无新请求、来源不可确认、时间不足或父自然热度不够时不会保温。受管热窗从最后一次有计量响应起算，旧接口缺少此证据时取更早的派发锚点。2875a 的 55 分钟对照仅 2/3 达标，未延长。
- 复用现有受管 socket、已加载线程与末轮读取器、原生转录读取器和无持久转录 hook 隔离。观测不调用 thread/resume。子 shell 只排除工作单元身份、Hook 代次和 PTY 控制变量，保留父已有过滤项、隔离存储根、端口、审核限制与子 CODEX_THREAD_ID。子 shell 以独立标志保留任务测试限制，PreToolUse 仍检查依据变更，不上报父活动。审批、提问或动态工具只交给匹配的子线程与回合，处理器须复核子权限并遵循取消信号。
- `directory` 是工作区、任务和来源会话独享的私有持久目录。每次操作先独占登记，首报、补证和解盲用独立操作键。结果包含私有正文、逐请求 requests、首读 read、compacted 和 resultPath。相同键重复提交会被拒绝，用 readHotForkStatus 区分 unregistered、completed、unknown 和 unconfirmed。AlreadyRegistered 表示禁止重投。ParentNotReadyError 表示原生边界尚未收尾，不能将收到 Stop hook 当成已可捕获。已交付的子轮续接只重验当前归属和 Stop，不要求父继续空闲。子取消只中断子轮、退订子线程，临时分支不能在进程重启后重建。由调用者管理结果保留期。
- `openHotFork` 仍可用于已有受信控制端口与独立工具分派的宿主。显式回传通过 `forwardHotForkExcerpt(binding, requestKey, operationKey, start, end, enqueue)` 选择原文范围，并由已有受管队列复核目标与幂等，分别确认受理与送达。父活动、缓存锚点、消息队列和回收不承载分身的生命周期。

## 计量与复核

- `node --import tsx scripts/measure-codex-hot-fork.mjs --threshold` 比较继承与临时覆盖。换用 --kanban-window 或 --implicit-window 核对大窗口和原生默认阈值，KANBAN_HOT_FORK_SYNTHETIC_INPUT 只设置本机回环的模拟用量。
- `KANBAN_HOT_FORK_READ_BENCHMARK=1 KANBAN_TEST_OUTPUT=full npm test -- test/runtime/diagnostics/managed-hot-fork.test.ts` 复跑 33.8 MB 转录读数和全部证据回放。时延只作本机观察，不作为断言阈值。

用 KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY 指明二进制。隔离边界探针使用 `node --import tsx scripts/measure-codex-hot-fork.mjs --boundaries`，可另选 --unpinned 或 --after-post。受管探针 --task --pair 实跑两个工具，设置 KANBAN_HOT_FORK_ALTERNATE_PATH_BINARY 可令 PATH 指向另一个安装版本，另加 --upgrade 就先用该版建会话，再用目标版续接。高负载下可为隔离回环指定独立打包的 KANBAN_HOT_FORK_TEST_HOOK_BUNDLE。上述边界、升级与配对探针均不允许订阅模式。

Claude 使用 `node --import tsx scripts/verify-claude-hot-fork-loopback.mjs --fixed --inherit-tools` 在本地回环验证 SDK 双快照，去掉 --fixed 验证直接分叉。Antigravity 使用 `node scripts/measure-agy-hot-fork.mjs` 只核对 ACP 能力和零请求创建，实际订阅需另加 --subscription 并先列预算。

对照仅在合成校准时建立。公共上界取父子空历史总输入和首次父读取的最大值。以父前对照总输入扣上界为目标历史量，净缓存读取除以该量得到覆盖估计，同时除以前后父净热读较小值计算相对值。两侧父净热读率都须至少 80%，每个子样本两项都须至少 90% 且标记正确。生产仅看自然用量。Codex 取 thread/turn 匹配的 tokenUsage.last，agy 取单个完成 agent_response 的 input + cache_read。缺失不补零。

- 离线重算与生命周期回归使用 `npm test -- test/runtime/diagnostics/hot-fork.test.ts test/runtime/diagnostics/managed-hot-fork.test.ts`。
- 本地合成测试使用 `node --import tsx scripts/measure-codex-hot-fork.mjs`，可分别加 `--boundaries` 或 `--read-only`。Claude 使用 `node --import tsx scripts/verify-claude-hot-fork-loopback.mjs`。
- 受管 TUI 使用 `node --import tsx scripts/measure-managed-codex-hot-fork.mjs`，`--task` 注入合成任务指导，`--verified-call` 专门验证受管准入（回环路由应被拒绝）。加 `--native-tools` 可查默认应用与父工具回合，`--disconnect` 仅允许运行本地断连回归。通过 KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY 指定确切的原生可执行文件，并核对端点与握手，需可用 node-pty。真实订阅另需显式 --subscription 和事前预算。--reuse-baseline 读取同一实验目录的原始空历史，验证版本、工具目录和来源，不能跨配置复用。
- 真实测试必须先核对预算和授权。仅显式 `--subscription` 开启真实请求，Codex 可再选择 `--builtin` 或 `--read-only`，agy 入口为 `scripts/measure-agy-hot-fork.mjs`。每配置在任务 scratch 使用独占标记，保留脱敏结果。不要清除标记重跑未知提交。


真实守卫回归可在 Node 22、对应 Codex 二进制上运行 `KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY="$(command -v codex)" npm test -- test/runtime/user-intent-records/tool-call-gate-hook.test.ts`。使用独立 HOME、合成决定和回环模型。子工具的测试命令仅尝试写入临时标记。断言 PreToolUse 拒绝且未向父会话接收端送入子事件。
