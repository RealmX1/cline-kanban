# 原生热分身实测与接入

## 续验（2026-12-31）

受管版本取自启动时实际解析的二进制、持久端点和同一 socket 的握手。PATH 曾指向 0.172.0，交接后已指向 0.180.0。始终用两个独立安装的绝对路径回归。旧版会话头可保留创建版本。升级续接只接纳本次启动后的新轮，端点与握手冲突、缺任一证据都在分叉前拒绝。启动版本不决定准入。受管路径实际核对活动线程、计量来源、模型、路由、服务档、工作目录、指导、权限、工具以及首发边界。能力查询的 `calibration.measuredVersion` 记录样本版本。协议相同可以复用校准条件，每个新分身仍按首个新增请求单独判断，不能把兼容性判断记作一次命中。

### 受管订阅

Codex 0.180.0，gpt-6.3-astra xhigh，ChatGPT，默认应用，470 个工具名的目录摘要，受管 TUI 与真实 Hook CLI。使用合成任务指导、独立目录、随机标记和隔离 HTTP 接收端。三组独立父历史中，第一组父末轮含本地 shell，另两组父末轮仅文本。每个子分身首轮都调用一次独立 shell，核对父、子身份和标记，父 Hook 无新增活动。第一组另做一次子续接。所有空历史、前后父对照只用于校准。没有使用用户的私有工作历史、生产任务或额外保温请求。

| 组 | 子首请求缓存读取 / 输入 | 冷读 | 扣除公共前缀后覆盖 | 捕获等待 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 37193 / 37301 | 108 | 99.9879% | 40 ms |
| 2 | 40075 / 40160 | 85 | 99.9891% | 30 ms |
| 3 | 46745 / 46830 | 85 | 99.9912% | 41 ms |

[脱敏逐请求计量](measurement-evidence/hot-fork-codex-managed-apps.jsonl)的空历史上界为 12,471。首轮实验在首个种子完成后等待应用目录超时，未创建子线程。用零模型请求的启动探针复核工具目录与基线一致后复用该空历史。两段合计 19 个可归属主请求，736,692 输入、480 输出 tokens，含上述未完成组。计划上限为 20 个主请求和 4 个可能的辅助标题请求，按 64k 输入、2k 输出估算合计 1,536,000 输入、48,000 输出 tokens。辅助请求无独立计量，不能用主请求读数推算套餐消耗。

### 运行边界

- 配置校准匹配实际计量字段来源、模型、路由、有效工具目录摘要、权限和启动指导。新版回合记录可省略协作模式，实际应用的线程设置仍必须明确为 default。工具目录变化、未知工具、配置漂移或未准备好分别拒绝。分身首发前再核对工具、绑定、末轮、压缩代次、响应 ID 和计量。调用者的时限、Stop 和已过期热窗优先。
- 受管父转录按块读取并逐行核验。一次只保留未完成行与必要的归属证据，读取前后核对文件身份、大小与修改时间。分片祖先未核实、尾行不完整或读取期间变化时拒绝。压缩失效前代计量，压缩后须有新单请求、同一次 token_count、真实窗口与完成回执。只有压缩而没有后续模型请求不算热源。
- 样本长度和单轮请求数只用于描述实测。诊断回归包含超过 8 MiB、251 请求和 378,383 输入 tokens 的合成边界。该规模未做真实订阅压测。有效来源仍需有 60 秒内的自然计量、扣除公共前缀后至少 90% 热读，窗口能容纳父末请求输入、输出及 8,192 tokens 余量。业务预算、试点开关和反思触发仍由调用方决定。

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

本卡共 126 个有独立计量的订阅主模型请求，输入 5,260,409 tokens，输出 3,498 tokens。不含回环、评审、其他卡及没有可归属主回合用量的辅助请求。回环曾观察到 TUI 自动生成标题，实际订阅侧的辅助用量未知。另一次 TUI 空基线在服务档位检查时停止，未取得合格计量且未分叉。初始三档 Codex 预算各 17 个请求，Antigravity 13 个，受管默认档含上述基线最多 18 个，任务指导档 17 个，最后复用同配置空基线验证公开入口 6 个。默认应用档含一个在创建子线程后、首请求前因工具仍在连接而停止的样本，共五次独立父历史、四个分身首请求，29 个有计量的主请求。最终预算含可能的标题请求共 36 次。预算按每请求 64k 输入、2k 输出估算，实际计量不等同套餐额度。

受管实验用仓库控制宿主启动原生 Codex TUI，运行正式 hook CLI。任务、历史、工作目录与关系均为合成数据，由隔离 HTTP 接收端提供父身份和交棒记录。父摘要由实验组装，未在用户真实任务中做压测。显式关闭外部插件及应用的 7 次有工具的分身首请求均只有 61 个冷读 tokens。每次子脚本只运行一次，写入自己的原生 ID，看板父身份不在子 shell，父 hook 新增事件为零。捕获新增等待 11–31ms，不含模型。没有为正在工作的父会话发送保温请求。

**不覆盖所有生产任务。** 使用 TUI 默认应用时，先以[同配置空历史](measurement-evidence/hot-fork-codex-0.172.0-starting.jsonl)建立 14,883 tokens 上界。第 2 个分身虽然回忆正确，但父工具返回后输入大幅增加，前置父净热读率约 80.5%（子覆盖约 80.9%），后置约 76.3%，首轮归因缺证。正式入口要求父净热度至少 90%，会在提交前拒绝。其余 3 个合格样本分别冷读 86、85、81 tokens。不能将历史样本的百分比解释成生产命中概率。校准时父、子各执行一次本地标记脚本，核对同一工具目录，未调用外部应用。首轮实验中目录仍在连接时最多等待约 15 秒（续验改为最多 30 秒，外部取消和单个 RPC 另有时限），等待发生在首发前，不在压缩 hook 内。上表捕获时间不含这部分等待。

- Codex 的标准路由为同一活动 app-server，隔离 HOME 与 cwd，未加载私有工作历史，早期显式隔离档关闭插件和 apps，默认应用档另列。前三档父策略为 workspace-write、on-request。只读子策略为 read-only、never，内置 shell 实读成功，回环指令下实际写文件失败。不能把这个结论外推至自定义工具。真实缓存校准不注入测试 hook。
- Antigravity 第一组在隔离 HOME 后 ACP 要求认证，未发子请求。第二组保留原生登录 HOME，显式隔离数据目录，关闭额外积分。父对照读取 42322/44644 和 42595/44900，独立子 ID、独立数据库和零读取均有证据。该次回读校验检查了 step 而非最终 result.response，故历史完整性未知。已修正后续探针，未重发。此样本保留零读取观察，缓存归因标记 unknown。
- Claude 裸 CLI 以原生 resume + fork-session 创建独立身份。父、子及子续接都保留合成标记和 Read 定义，真实 Read 返回的随机值只出现在子历史。未测试交互式 scratchpad、生产插件和真实缓存。
- [旧版本对照](agent-session-fork-prompt-cache-investigation-final-report.md#本轮结果)单列。Codex 0.166.0 Sol max 临时分支有六次命中，普通持久化十二次未越过公共上界。Claude 2.1.323 Opus/Sonnet 5.5 各一次缺后置对照。agy 1.5.9/1.5.10 Argon、Hydrogen 原生有冷读，前缀改写方案仍缺完整同版本对照。不启用旧补丁或实验中继。

## 能力边界

| 能力 | Codex 当前配置 | Claude 当前配置 | Antigravity 当前配置 |
| --- | --- | --- | --- |
| 父历史、独立工具、同进程续接 | 均通过 | 回环通过 | 仅证实独立身份和数据库 |
| 首请求热读 | 完成轮临时分支通过 | 缺证 | 观察到零读取，归因缺证 |
| 只读、指定组合 | 内置只读通过，任意工具组合缺证 | Read 单工具实测，权限变化后热读缺证 | 缺证 |
| 同源配对、在途、压缩前 | 有下述回环证据，未签发热读能力 | 旧在途探针只覆盖无工具子分身 | 缺证 |
| 进程重启后恢复 | 临时线程不支持 | 未验证 | 未验证 |

Codex 直接双 fork 和持久种子再双 fork 都没有在创建时调用模型。按子请求标记定位，直接双 fork 除 message ID 外前缀相同，原始 ID 不同。最初持久种子未传完整启动参数，观察到工具声明差异。对齐启动参数后，种子双分支与直接分支的内容投影、工具、指令一致，种子路径的缓存键仍与直接路径不同，两种路径各抽一个分身续接，都能调用动态工具。不据此承诺同源或借兄弟热读推断首请求命中。临时种子二次 fork 的旧交接记录 9/9 拒绝。单次 sample 在工具调用场景不提供同等执行能力。

真实 0.172.0 hook + 回环服务中，父工具分两步各执行一次。两个截止点分别保留零个及一个结果，在途项带 aborted。主动压缩的 PreCompact 内只等原生 fork 回执，500ms 截止，成功样本新增等待约 7.8ms（[回环记录](measurement-evidence/hot-fork-boundaries.jsonl)）。PostCompact 后启动子轮，保留两个先前结果。自动压缩复用 [2875a 交接摘要](measurement-evidence/hot-fork-2875a-reuse.jsonl)的三组真实 hook 数据，双建等待 13/21/17ms，默认阈值下 6/6 子首轮二次压缩，子阈值有余量时等待 15/23/15ms，6/6 保留旧回复。时间均为回环接收端的新增等待。未测完整 Kanban 生产链路，也不改变主会话压缩策略。通用分身本身不改变生产白名单。另行接入热反思的项目可在后续启动的 Codex 0.172.0 上选配 Hook，收到压缩开始信号仍不足以证明可以调用压缩前热分身。

本机实测断开控制连接不会自动停掉子回合。回环断连时子线程 active 且有一个后台终端，同代端点核对成功后仅中断已知子回合、清理子后台终端，子线程恢复 idle，父终端数保持零。两个连接故障窗口（先报错后断开、中断请求在途断开）也已用端口桩验证。重连不能确认同一代端点、临时身份或回合 ID 时，返回 HotForkUnconfirmedError 并保留未确认记录，不推测父线程或重发。重启后只读原记录，不重建临时分身。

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

- `queryHotFork(config)` 只查能力。`requireMeasuredParent` 另查本次真实权限、输入规模、自然热度与剩余窗口。缺失或不一致会返回空值或抛出具体错误。缺证不得改走无历史启动。只读仅适用于此前实测的内置工具 workspace-write 分支。指定任意工具组合、在途、压缩前及双分身尚未放行。
- `createCodexTaskForkBinding` 用持久启动描述核对端点和进程代次，以握手核对当前版本。检查已加载的空闲主线程、真实 ChatGPT 路由、受支持工具集、系统指导与启动记录匹配。受管档从 Codex TUI 当前轮取证，要求实际生效的默认协作模式、danger-full-access、never、服务档 default。隔离回环可以验证协议，不会成为订阅校准。可用配置及其证据由 queryHotFork 查询。
- 按原生转录单条 token_usage_record 与 token_count.last_token_usage 对照，保留完整历史的压缩代次。手动压缩后无新请求、来源不可确认、时间不足或父自然热度不够时不会保温。受管热窗从最后一次有计量响应起算，旧接口缺少此证据时取更早的派发锚点。2875a 的 55 分钟对照仅 2/3 达标，未延长。
- 复用现有受管 socket、已加载线程与末轮读取器、原生转录读取器和无持久转录 hook 隔离。观测不调用 thread/resume。子 shell 只排除工作单元身份、Hook 代次和 PTY 控制变量，保留父已有过滤项、隔离存储根、端口、审核限制与子 CODEX_THREAD_ID。子 shell 以独立标志保留任务测试限制，PreToolUse 仍检查依据变更，不上报父活动。审批、提问或动态工具只交给匹配的子线程与回合，处理器须复核子权限并遵循取消信号。
- `directory` 是工作区、任务和来源会话独享的私有持久目录。每次操作先独占登记，首报、补证和解盲用独立操作键。结果包含私有正文、逐请求 requests、首读 read、compacted 和 resultPath。相同键重复提交会被拒绝，用 readHotForkStatus 区分 unregistered、completed、unknown 和 unconfirmed。AlreadyRegistered 表示禁止重投。ParentNotReadyError 表示原生边界尚未收尾，不能将收到 Stop hook 当成已可捕获。已交付的子轮续接只重验当前归属和 Stop，不要求父继续空闲。子取消只中断子轮、退订子线程，临时分支不能在进程重启后重建。由调用者管理结果保留期。
- `openHotFork` 仍可用于已有受信控制端口与独立工具分派的宿主。显式回传通过 `forwardHotForkExcerpt(binding, requestKey, operationKey, start, end, enqueue)` 选择原文范围，并由已有受管队列复核目标与幂等，分别确认受理与送达。父活动、缓存锚点、消息队列和回收不承载分身的生命周期。

## 计量与复核

对照仅在合成校准时建立。公共上界取父子空历史总输入和首次父读取的最大值。以父前对照总输入扣上界为目标历史量，净缓存读取除以该量得到覆盖估计，同时除以前后父净热读较小值计算相对值。两侧父净热读率都须至少 80%，每个子样本两项都须至少 90% 且标记正确。生产仅看自然用量。Codex 取 thread/turn 匹配的 tokenUsage.last，agy 取单个完成 agent_response 的 input + cache_read。缺失不补零。

- 离线重算与生命周期回归使用 `npm test -- test/runtime/diagnostics/hot-fork.test.ts test/runtime/diagnostics/managed-hot-fork.test.ts`。
- 本地合成测试使用 `node --import tsx scripts/measure-codex-hot-fork.mjs`，可分别加 `--boundaries` 或 `--read-only`。Claude 使用 `node scripts/verify-claude-hot-fork-loopback.mjs`。
- 受管 TUI 使用 `node --import tsx scripts/measure-managed-codex-hot-fork.mjs`，`--task` 注入合成任务指导，`--verified-call` 专门验证受管准入（回环路由应被拒绝）。加 `--native-tools` 可查默认应用与父工具回合，`--disconnect` 仅允许运行本地断连回归。通过 KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY 指定确切的原生可执行文件，并核对端点与握手，需可用 node-pty。真实订阅另需显式 --subscription 和事前预算。--reuse-baseline 读取同一实验目录的原始空历史，验证版本、工具目录和来源，不能跨配置复用。
- 真实测试必须先核对预算和授权。仅显式 `--subscription` 开启真实请求，Codex 可再选择 `--builtin` 或 `--read-only`，agy 入口为 `scripts/measure-agy-hot-fork.mjs`。每配置在任务 scratch 使用独占标记，保留脱敏结果。不要清除标记重跑未知提交。


真实守卫回归可在 Node 22、Codex 0.172.0 上运行 `KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY="$(command -v codex)" npm test -- test/runtime/user-intent-records/tool-call-gate-hook.test.ts`。使用独立 HOME、合成决定和回环模型。子工具的测试命令仅尝试写入临时标记。断言 PreToolUse 拒绝且未向父会话接收端送入子事件。
