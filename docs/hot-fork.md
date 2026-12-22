# 原生热分身实测与接入（2026-12-23）

## 结果

Codex 0.172.0 的 ChatGPT 订阅在下表三种配置均通过。每个样本有独立合成父历史，子首个新增请求回读父开头的随机标记。每组第一名分身再执行一次工具、取回随机值并在下一轮复述。分身创建未拼接历史，也未请求模型。当前交付为内部库，无自动调度和界面入口。

| 版本、模型与路径 | 首请求缓存读取 / 总输入 | 冷读 tokens | 证据 |
| --- | --- | --- | --- |
| Codex 0.172.0，gpt-6.3-astra xhigh，内置工具 + fixture_read | 46426/46477，46426/46478，46428/46479 | 51，52，51 | [动态工具](measurement-evidence/hot-fork-codex-0.172.0.jsonl) |
| 同上，只用内置工具，workspace-write → workspace-write | 46374/46425，46370/46422，46375/46428 | 51，52，53 | [shell 读文件](measurement-evidence/hot-fork-codex-0.172.0-builtin.jsonl) |
| 同上，只用内置工具，workspace-write → read-only | 46360/46577，46365/46585，46359/46576 | 217，220，217 | [只读](measurement-evidence/hot-fork-codex-0.172.0-readonly.jsonl) |
| Antigravity 1.6.2，Gemini Neon XHigh，stream-json + ACP | 0/44910 | 44910 | [首组即停](measurement-evidence/hot-fork-agy-1.6.2.jsonl) |
| Claude Code 2.1.331，Sonnet 4.6 合成回环，bare | 无订阅计量 | 未知 | 原生登录检查未登录 |

合计 57 个有计量的订阅模型请求，输入 2,439,440 tokens，输出 1,304 tokens。计量来自原生客户端，不推算套餐剩余额度。三个 Codex 配置预算各 17 个请求，Antigravity 13 个，均按每请求最多约 64k 输入、2k 输出估算。工具可追加模型请求，这些估算不是服务端硬限额。

- Codex 的标准路由为同一活动 app-server，隔离 HOME 与 cwd，未加载私有指令、插件、apps 或外部工具服务。基础父策略为 workspace-write、on-request。只读子策略为 read-only、never，内置 shell 实读成功，回环指令下实际写文件失败。不能把这个结论外推至自定义工具。真实缓存校准不注入测试 hook。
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

真实 0.172.0 hook + 回环服务中，父工具分两步各执行一次。两个截止点分别保留零个及一个结果，在途项带 aborted。主动压缩的 PreCompact 内只等原生 fork 回执，500ms 截止，成功样本新增等待约 6.1ms（[回环记录](measurement-evidence/hot-fork-boundaries.jsonl)）。PostCompact 后启动子轮，保留两个先前结果。自动压缩复用 2875a 交接的三组真实 hook 数据，双建等待 13/21/17ms，默认阈值下 6/6 子首轮二次压缩，子阈值有余量时等待 15/23/15ms，6/6 保留旧回复。时间均为回环接收端的新增等待。未测完整 Kanban 生产链路，也不改变主会话压缩策略。现有生产 PreCompact 白名单只认 0.164.0，未扩大。

## 2875a 调用约定

导入 [内部入口](../src/hot-fork/index.ts)。调用方为可信运行时，持有活动端口及独立会话绑定。接口不向浏览器暴露原生控制端口。先使用 queryHotFork 查询实际配置，再检查特定父会话。

```ts
const availability = queryHotFork((await host.observe()).config);
if (availability.reason) throw new Error(availability.reason);
const child = await openHotFork(host, requestKey, ["tools", "continue"]);
try {
    const result = await child.send(operationKey, message);
    // result.first、requests、read、compacted、resultPath 单独保存
    // 再次 send 需新操作键。显式选取正文片段后才调用 forwardHotForkExcerpt。
} finally {
    await child.close();
}
```

- host 从已核验的当前主会话、原生启动回执、配置和自然计量构造。挂接 CodexForkTurns.notify / close 至同一控制连接的通知与断连处理器。只允许已隔离的工具和 hook 分派，按 threadId、turnId、callId 归属。禁止复用父任务写身份、父队列、父缓存锚点和父回收登记。父任务停止、执行权变化或宿主断开须触发 host.signal。受管宿主负责观察真实工具设置及权限漂移，不能让模型自行填写观测值。
- [实际配置键](../src/hot-fork/capability.ts)须全部匹配，46k–47k 父输入是本轮校准区间，额外插件、跨进程、不同推理档、未结束目标均不自动放行。一次 fork 固定已完成末轮，记录压缩代次、父子 ID 和等待。显式请求 readOnly 只接受内置工具已测路径。其他权限和边界请求缺证即拒绝。不能将通用任务默认设置当成父生效配置。
- directory 是调用者提供的私有持久目录，按工作区、任务和源会话隔离。独占登记后才发原生请求，重复键只允许 readHotForkResult 查结果，文件缺失代表未知。取消只操作子线程，临时线程丢失绝不重建重发。结果含私有正文，按宿主会话保留规则清理。显式回传以 UTF-16 起止偏移选取片段，交由已有受管队列校验身份与幂等投递，受理与送达分开处理。
- 本卡不接管消费策略。任务入口 withCodexTaskHotFork 从 TaskForkBinding 读取摘要和受信启动记录，捕获和首次发送前核对工作区、进程代次、原生线程、最新完成轮、用户 review 交棒和缓存锚点。以调用者过期时间和观测后 60 秒的较早者为限。审批与工具仅分派给当前子回合，宿主必须提供独立处理函数，不得自动同意。实际 Kanban 任务宿主需提供上述绑定，尚未验证生产启动配置；缺证时不启用。捕获后到首个请求之间父代次或已完成轮次变化时拒绝。工具回合逐请求留存，取已接受回合的第一条有效单请求用量。压缩或计量不可拆分时首读判断为空，停止自动续接。

## 计量与复核

对照仅在合成校准时建立。公共上界取父子空历史总输入和首次父读取的最大值。以父前对照总输入扣上界为目标历史量，净缓存读取除以该量得到覆盖估计，同时除以前后父净热读较小值计算相对值。两侧父净热读率都须至少 80%，每个子样本两项都须至少 90% 且标记正确。生产仅看自然用量。Codex 取 thread/turn 匹配的 tokenUsage.last，agy 取单个完成 agent_response 的 input + cache_read。缺失不补零。

- 离线重算与生命周期回归使用 `npm test -- test/runtime/diagnostics/hot-fork.test.ts`。
- 本地合成测试使用 `node --import tsx scripts/measure-codex-hot-fork.mjs`，可分别加 `--boundaries` 或 `--read-only`。Claude 使用 `node scripts/verify-claude-hot-fork-loopback.mjs`。
- 真实测试必须先核对预算和授权。仅显式 `--subscription` 开启真实请求，Codex 可再选择 `--builtin` 或 `--read-only`，agy 入口为 `scripts/measure-agy-hot-fork.mjs`。每配置在任务 scratch 使用独占标记，保留脱敏结果。不要清除标记重跑未知提交。
