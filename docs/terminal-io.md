# 终端 IO：输出反应框架、持久终端 visibility 协议、PTY/argv 特殊字符安全、PTY 环境隔离

本文是终端子系统四块「读代码要拼很久才能拼出来」的机制说明：

1. **output-reactions**：跨 harness 的「解码后 PTY 输出 → 检测信号 → 执行动作」扩展点（首个成员是连接中断自动续跑）。
2. **持久终端 visibility 协议**：浏览器标签页隐藏/重现时，xterm 渲染与服务端快照如何协同，避免「延时摄影」回放。
3. **PTY/argv 特殊字符安全**：agent 启动参数（如 `opus[1m]`）在 darwin/linux 与 Windows 两条链路上各自为什么安全。
4. **PTY 环境不继承宿主终端身份**：为什么 `TMUX` 等变量必须在进 PTY 前剥掉。

---

## 1. 输出反应框架（`src/terminal/output-reactions/`）

### 定位与形状

跨 harness 扩展点：每个 reaction 监听**解码后**的终端输出，匹配某种信号（连接错误、配额提示、特定提示符……），守卫（退避/去重/空闲门控）通过后执行动作（注入续跑指令、调度兜底定时器、更新「连接重试」UI 状态）。接口与引擎在 `output-reaction.ts`：

- `OutputReaction`（`output-reaction.ts:70-89`）：`id` / `appliesTo(agentId)` / `createState()` / `onOutput`（每个新 chunk）/ `onAttempt`（兜底定时器或 prompt-ready 触发）/ `triggerNow`（手动立即续跑）/ `dismiss`（手动移出重试列表）/ `standDown`（会话翻入 user 回合时让位）。
- 引擎是**模块级单例、无 per-session 状态**；每个会话的状态由 `createSessionState()` 产出、由 session-manager 持有（`output-reaction.ts:11-15` 设计注释）。
- 所有 PTY 副作用（注入、定时器、提示符就绪判断、重试状态、日志）经 `OutputReactionActions`（`output-reaction.ts:34-66`）由 session-manager 注入——reaction 只决定「何时/是否」动作，实现入口是 `session-manager.ts:1363` 的 `buildOutputReactionActions(taskId)`。

### 驱动链与挂载条件

- 驱动链：`session-manager.ts:2824` 的 `handleTaskOutput` → 攒批 → `flushPendingOutputAnalysis`（:1177）→ `outputReactionEngine.onOutput`（:1325）。注意 reaction 检测跑在攒批后的 flush 里，不是逐 chunk 裸跑。
- 引擎只在两个条件同时满足时才挂载：全局开关 `autoContinueOnConnectionDropEnabled` 开启（`src/config/runtime-config.ts`），且 agent 命中某个 reaction 的 `appliesTo`——挂载判定在 `session-manager.ts:1123`（`engine.isActiveFor(request.agentId)`，不活跃则不为该会话建 reaction 状态、不解码输出）。
- 检测文本管线是 `normalizeTerminalText(stripAnsiAndControl(...))`，两个函数都在 `src/terminal/terminal-output-normalization.ts`（:41、:122）。**不能用裸 `stripAnsi`**：Claude 的错误行会用 `\r` 重绘，不做滚动归一化会漏检。实际分层：chunk 进 reaction 前已 `stripAnsiAndControl`（见 `OutputReactionContext.chunkText` 注释，`output-reaction.ts:23-28`），reaction 内部再套 `normalizeTerminalText`（`connection-drop-auto-continue.ts:184`）。

### 首个成员：connection-drop-auto-continue

监听瞬时连接错误（VPN 掉线：`connection closed mid-response`、`econnreset`、5xx……），等 agent 回到空闲提示符后注入一条简短续跑指令——指令引用 Kanban 自管的 markdown 文件（`~/.cline/kanban/agent-continuation-instructions/`，路径常量与文件生成在 `network-interruption-continuation-instructions.ts:16,54`），以**无限指数退避**重试，直到 agent 恢复推进（恢复判据 =「到下一个退避 tick 之前没有新错误」）。

两个不靠读注释就发现不了的门控（都在 `output-reaction.ts` 的 actions 契约里）：

- **facet 主门控 `isAgentTurnActive`**（`output-reaction.ts:54-63`）：仅在活跃 agent 回合（`turnOwner==="agent"`）才允许起 episode。根治的场景：agent 正在向用户提问（AskUserQuestion / ExitPlanMode / 权限确认）时输出文本与真实掉线**完全同形**（静默 + 停在提示符），瞬时错误正则会命中 agent 自产的问题/选项文本；`classifyConnectionError` 无法在文本层区分，唯一兜底 `isAgentOutputQuiet` 对提问态恰好失效，所以用 facet 这个带外信号门控。配套的 `standDown`（`session-manager.ts:2350` 经 `engine.onUserTurnStart` 转发）兜「PTY 输出先于 hook 落地、episode 已起」的竞态，消除 retrying 徽标闪现。
- **首档退避 4s 特意大于输出静默阈值 2s**（`AGENT_OUTPUT_QUIET_THRESHOLD_MS`，`src/core/session-activity.ts`；注释见 `connection-drop-auto-continue.ts:21-27`）——改其中一个数时必须连同另一个一起看。

当前 `appliesTo` 只覆盖 claude/codex（`connection-drop-auto-continue.ts:173-175`）；Cursor 的连接错误适配仍是独立 TODO。Factory Droid / Kiro 按 [维护范围约定](../AGENTS.md) 保留现有接入、停止后续适配，不再列为连接错误适配待办。

### 如何新增 reaction

1. 实现 `OutputReaction` 接口（`output-reaction.ts:70-89`），per-session 状态以 `unknown` 透明存储、方法内部自行 cast。
2. 在 `output-reactions/index.ts` 的 `buildDefaultOutputReactions()`（:9-14）里追加注册。
3. 若需要新的 PTY 副作用，扩展 `OutputReactionActions` 并在 `session-manager.ts` 的 `buildOutputReactionActions` 里接线——不要绕开它直接碰 PTY。

---

## 2. 持久终端的 visibility 协议

当前终端双通道支持无上下文复用的 permessage-deflate，活输出维持 16KiB 分帧；解析后 ACK 按 32KiB/8ms 聚合。新端默认在隐藏时声明 `paused_output`，服务端停止该观看者的画面传输，Agent、mirror 和必要活动观察继续运行；非活跃任务暂停仍关闭。完整参数、分片恢复及自动验收见 [远程终端响应实现与验证](remote-terminal-response-implementation-and-validation.md)。

agent 终端是持久 xterm（`web-ui/src/terminal/persistent-terminal-manager.ts`），终端实例跨浏览器标签页切换保持存活。要解决的问题：**浏览器会暂停隐藏标签页的 `requestAnimationFrame`/`setTimeout`**，xterm 的渲染器随之停摆——若隐藏期间照常写入，活输出只会在渲染队列里堆积，回到前台时「延时摄影」式回放（话多的 TUI 上可达数分钟）。

### 协议内容（管理器自监听 `visibilitychange`，`:501`）

- **隐藏时**：优先声明 `paused_output`。服务端把该观看者的恢复序号加一、清零未确认字节并停止转发；客户端不再确认暂停期间到达的帧，以免用新序号把旧输出记入新账。连续观察租约、协议不支持或声明失败时，仍跳过 `enqueueTerminalWrite`，但按聚合规则回 `output_ack`（服务端靠 ack 做背压），照常 `notifyOutputText(decoded)`，并置 `needsSnapshotResync = true`。每个 chunk 无论可见性都先经流式 TextDecoder 解码。
- **回前台时**：优先通过 `declare_output_demand` 核对已应用的输出版本。版本与流代次未变时走免快照连续输出，`output_demand_state` 公布当前恢复序号；客户端只在序号前进时改用它，并取消尚未发出的旧批次。否则沿用 `needsSnapshotResync` 与 `request_restore`。两条路径都先武装恢复门控，再请求服务端镜像，避免逐帧追赶。
- **竞态门控**：快照在途期间到达的实时 chunk 属于「将被快照整段覆盖」的过期窗口——ack + 丢弃，但**不再置 `needsSnapshotResync`**（快照本就在途，置位会自触发下一轮 `request_restore` 死循环）。开始等待时淘汰旧写队列和恢复代次；若 `AWAITING_RESTORE_SNAPSHOT_TIMEOUT_MS` 内快照未到，则按既有退避轮换 `clientId`、重连两条通道，不能在未知的屏幕和鼠标模式上继续渲染。
- 服务端 `TerminalStateMirror`（`src/terminal/terminal-state-mirror.ts:24`）**与观看者可见性无关地实时保持最新**，这正是快照便宜的的原因（`ws-server.ts:726-727` 注释：初次连接与 `request_restore` 共用同一条快照路径）。

### 双通道恢复与过期快照隔离

IO 和 control 共同构成一个 viewer 的恢复握手：任一通道断线，都淘汰当前写队列与恢复、轮换 `clientId` 并成对重连。两条新通道打开且当前快照完成落屏后才报告就绪；反复断线保留指数退避，完整握手后连续稳定五秒才清零。

每次恢复绑定代次、`clientId` 和两条 socket 身份。等待写队列后先核验，再把 CAN + RIS 写入 xterm 原生解析队列：CAN 终止旧的半截控制序列，RIS 排在已提交但尚未解析的旧字节之后清屏，不能用同步 `terminal.reset()` 越过这些字节。原生重置完成后才调整尺寸、写快照；每个快照分片执行、写回调、最终滚动和 `restore_complete` 同样受当前身份约束。新恢复取代旧恢复后，旧回调不得重新清屏、补写、滚动或报告就绪。

control 快照到达只证明服务端已关闭后续输出转发，不能证明另一条 IO 的旧帧已到齐。既有 viewer 再次恢复时，快照到达后保留 `clientId` 和 control，替换 IO；旧 IO 的事件从此失效，新 IO 连接时服务端仍在快照握手门控中。客户端门控保持到快照完整落屏且新 IO 已打开，随后发送 `restore_complete`，服务端才把快照之后的输出交给新 IO；新 IO 迟迟未打开时仍由恢复超时成对重连。IO 替换会重建背压记账，所以旧输出 ACK 同时核对 IO 与 control 身份，不得扣减新 IO 的未确认字节。

恢复只使用服务端 mirror 与 WebSocket 握手，不重启活着的 agent，也不修改终端滚动选项：全屏 TUI 恢复 alternate buffer 与原生鼠标协议，shell 和 `--no-alt-screen` 保留 normal buffer 的历史滚动。回归覆盖见 `persistent-terminal-manager.test.ts` 与 `web-ui/tests/persistent-terminal-fullscreen-restore.spec.ts`，后者使用真实 xterm 和隔离的模拟 WebSocket 对端。

新端声明 `restoreProtocolVersion=2` 后使用带完整恢复身份的 `restore_begin / restore_chunk / restore_end`，正文每片至多 64KiB UTF-8。有效接收和解析进展续期，两端另设 60 秒总时限；超时、缺片或缓冲溢出关闭观看连接并重新握手，不再强开恢复闸门。三次连续失败后保留画面与错误，等待 online、重新可见或工作区状态流重新连接再接续。恢复中隐藏会取消等待，返回时重新核验。

### 新增终端 WS 消息要动的三处

1. `src/core/api-contract.ts`——控制消息 zod union（`output_ack` 在 :2880、`request_restore` 在 :2894，新消息加进同一 union）；
2. `src/terminal/ws-server.ts`——服务端分发；
3. `web-ui/src/terminal/persistent-terminal-manager.ts`——客户端收发。

只改两端会得到「发送成功但永远无人处理」的消息，协议层没有任何报错。

---

## 3. agent 启动参数经 PTY/argv 的特殊字符安全

背景问题：形如 `opus[1m]` 的模型 id 里的方括号，经 Kanban 的 PTY 启动链路会不会被吞、被 glob 展开或被 shell 改写？结论：**安全，但这是两条平台链路各自成立，而不是「全平台都不经 shell」**——概括成单一不变量会写出错误的架构文档。

### darwin / linux：不经 shell

`src/terminal/pty-session.ts` 的 `PtySession.spawn`（判定与拼装在 :134-136）在非 Windows 分支直接 `pty.spawn(binary, argvArray, options)`（:150）exec，没有 shell 参与，特殊字符天然安全。

### Windows：仅部分启动经 shell，经 shell 的那部分靠转义保证安全

走不走 shell 由 `shouldUseWindowsCmdLaunch`（`src/core/windows-cmd-launch.ts:135-171`）判定：

- **返回 false（仍直接 argv exec）**：binary 本身是 `cmd`/`cmd.exe`/`ComSpec`；或后缀为 `.exe`/`.com`——无论显式写出还是经 PATHEXT 解析所得（`resolveWindowsBinaryExtension`，:57-97）。
- **返回 true（经 cmd）**：`.cmd`/`.bat` shim，以及「后缀完全无法解析」的兜底（:170）。claude 在 Windows 上是 npm 的 `.cmd` shim，故落在经 shell 的一支。

为 true 时（`pty-session.ts:134-136`）：spawn 二进制换成 `resolveWindowsComSpec()`（即 `cmd.exe`，:116-119），参数由 `buildWindowsCmdArgsCommandLine`（:121-126）拼成 `/d /s /c "<command>"`。其中每个参数经 `escapeWindowsArgument`（:107-114）做 cross-spawn 式转义：先整体加引号，再对 cmd 元字符逐个加 `^`。`[` `]` 在元字符表 `WINDOWS_CMD_META_CHARS_REGEXP`（:4，`/([()\][%!^"`<>&|;, *?])/g`）内且被正确处理——`opus[1m]` 转义后为 `^"opus^[1m^]^"`；引号本身也被 `^` 转义，故 cmd 全程不进入引号态；`/S` 剥掉最外层引号后，`CommandLineToArgvW` 解析出的仍是逐字的 `opus[1m]`。

### 契约侧不额外设限

`runtimeTaskTerminalAgentModelOverrideSettingsSchema`（`src/core/api-contract.ts:156-160`）对模型 override 只要求 `modelId` 为非空 trimmed 字符串（superRefine 只额外校验 cursor 的 id 合法性），不限制字符集——安全责任完整落在上述启动链路上，契约层不兜底也不重复检查。

---

## 4. PTY 环境不继承宿主终端身份

Kanban 的 PTY 是一个全新的终端（前端 xterm.js），不是宿主 tmux / screen / zellij 的 pane，也不是宿主 iTerm 的会话。`buildTerminalEnvironment`（`src/terminal/session-manager.ts`）因此在继承 `process.env` 时剥掉 `INHERITED_HOST_TERMINAL_IDENTITY_ENV_KEYS_STRIPPED_FROM_KANBAN_PTY` 列出的身份变量（`TMUX*`、`STY`、`ZELLIJ*`、`TERM_PROGRAM_VERSION`、iTerm 的会话/能力变量等），agent 终端与 shell 终端两条路径都生效。调用方经 `sources` 显式传入的同名键不受影响；`TERMINFO_DIRS` 这类 terminfo 查找路径刻意保留。

触发事故（2026-09-29，Codex 0.158.0）：Kanban 运行时跑在 tmux 里，Codex 子进程继承了 `TMUX`/`TMUX_PANE`。Codex 0.158 起会据此执行 `tmux display-message -p '#{mouse}'`（上游 `codex-rs/tui/src/tui/tmux.rs`），宿主 tmux 为 `mouse off` → `MouseCapture::DisabledByTmux` → 不开鼠标上报、改开 `?1007h` alternate scroll（`alternate_screen.rs::configure_input`）。xterm.js 在 alt buffer 且无鼠标上报时把滚轮翻译成 ↑/↓，于是滚轮不再滚 Codex 自己的全屏 transcript，而是翻输入框的历史 prompt。

新增「宿主终端身份」类变量时同样加进该常量；已在运行的会话进程保留旧环境，需重启会话才生效。

## 5. 输入字节与恢复后的鼠标坐标编码

终端输入包含二进制协议，不能把每个 `Buffer` 独立按 UTF-8 解码。旧式鼠标报告 `ESC [ M CB Cx Cy` 的坐标是单字节；高位坐标经解码会变成三字节替换字符，TUI 消费完固定长度报告后把余字节当作普通输入。`PtySession.write` 与 PTY host 注册表因此直接向 node-pty 写原始 `Buffer`；普通字符串仍交由 node-pty 编码，跨消息拆开的 UTF-8 字节也保持原样。

`@xterm/addon-serialize` 保存鼠标跟踪模式（如 `?1003h`），但不保存坐标编码（`?1006h` / `?1016h`）。`TerminalStateMirror` 经公共 parser API 观察这些模式的开启、关闭及 RIS 完整重置，将当前编码放在恢复快照开头；必须先恢复编码，再启用鼠标跟踪，避免浏览器分片恢复期间短暂发送旧式报告。软重置沿用 xterm 本身的编码语义，旧式协议不会被强制升级为 SGR。

任务 `6377d` 的隔离原生 Codex 探针复现了损坏报告向 composer 插入 `-`，也发现合成的 DCS 状态应答能插入 `1$r0m`。后者仅证明另一种污染机制可能存在，尚未在真实静置现场捕获，不作为本次新增协议过滤的依据。短时静置未复现不能证明间歇性问题已解决；真实部署后的自然使用观察仍需保留。

本次原生 `0.162.1` 探针还发现，隔离 `CODEX_HOME` 中的 `packages/app-server-daemon/releases/…/bin/codex` 后台进程可在主 TUI 退出后继续持有 SQLite 维护锁、重建已删目录。删除测试 HOME 前需按专属目录与可执行文件身份核对并回收这些后台进程；主 TUI 的退出事件不足以证明探针已完全清理。

## 6. Codex 程序化投递保留当前草稿

`session-manager` 对已启动的 Codex 普通文字优先调用 `codex-native-prompt-delivery.ts`，通过当前 TUI 独享的
控制端点执行 `turn/start`。投递不读写 composer 正文，不依赖草稿导出或编辑器暂存。用户手动 Ctrl+G 仍打开原
编辑器；Ctrl+S／Cmd+S 的进程专属桥接与回执恢复另见 `docs/codex-draft-stash-to-prompts.md`。注入时草稿原地保留，
不进入 Prompt Library。本路线不扩展附件存储；启动交接与 slash
命令仍走既有终端路线。

普通文字提交前检查 workspace、conversation session、本代 incarnation、原生 thread 与 cwd。只使用已经加载且没有
`inProgress` 回合的 thread，不 resume、不自动 steer。模态待答与真人正在输入时继续让路，并在原生提交前再次
执行既有 RVF 独立用户回合门禁和代际检查。调用只含正文与客户端消息 ID，模型、推理档位、权限及 Plan 模式均
继承当前会话。

确认投递需要读回实际 `userMessage` 并精确匹配正文。若原生项提供 `clientId`，它必须等于写前登记的客户端 ID。
缺少该字段时才接受原生消息 ID 对应，或由 API 返回的新回合定位。Codex `0.164.0` 的客户端消息 ID 与实际用户消息 ID 可以不同。确认后四个 ID
以 `codexNativePromptDeliveryEvidence` 经过回执与队列持久化，并在注入账本 / CLI `message-status` 中以
`codex_native_prompt_delivery_evidence` 返回；这些信息不替代 RVF 的 checkpoint、nonce 与独立回合核验。

持久日志证明此前没有发起请求时，预检读取最新回合页，历史分页不阻塞首次发送。发送后的补证仍按原查询进度跨页进行。
所属命令结果在本地握手确认 Codex 0.174.0 或 0.178.0、具备持久日志和执行归属校验时走 `turn/start.toolOutput`。
输入数组为空，工具名为 `kanban_command_result`，命名空间绑定本次操作。工作中的结果可进当前回合。
只有读回名称、命名空间、正文及适用的回合 ID 都匹配的 `functionCallOutput` 才确认。其证据保存在
`codex_native_prompt_delivery_operation.ownedToolOutput`，不用于证明用户输入或生成独立回合。其他版本沿用原有文字路径。

一旦尝试 `turn/start`，超时、断线或响应无效后只重连查询，不重发，不切回 PTY。无法确认时落
`codex_native_prompt_delivery_unconfirmed`，队列禁止自动重投。原生能力在提交前不可用时，PTY 后备必须确证
当前输入框为空；只看历史 `›` 或“没见过手输字节”不足以判空。`codex-terminal-composer-occupancy.ts` 使用
当前光标位置与 dim 占位文本判空；读不全保持未知，不从自动折行的屏幕拼出“无损草稿”，也不借用 Claude 的
Ctrl+S 暂存语义。连续可信空框读数可以解除删除至空后残留的输入侧争用闩。

Claude 的同一对账不要求人离开终端（`isClaudeFrameProofOfEmptyInputBox`）：最后一次按键已停稳 3 秒、最后一次可能增加
内容的输入之后有过输出，且连续三拍读到空框或已确证的淡色占位提示，就解除闩。粘贴未收完（包括本侧超时封账）时不解除；
本次输入中光标离开过末尾时，空框读数排除不了残留空格，退回「人离开 5 分钟」。Claude 2.1.358 隔离实测：退格、Ctrl+U、
双 Esc 删空后都读作空框；空框上再按退格没有任何输出；未闭合的粘贴在屏上看不见，这三种删除也清不掉它；在空框按 `?` 打开
快捷键面板也会让闩置位。鼠标与焦点上报在 `writeInput` 入口单独放行，不算按键；但点击会移动 Claude 的光标，框里可能有内容时
按「光标离开过末尾」记下。争用超时日志带 `composer=` 读屏分类（不含正文），用来区分真草稿和闩未复位。

真实隔离回归见 `test/integration/codex-native-prompt-delivery-preserves-composer.integration.test.ts`：本地模拟
模型、受管 Codex、长草稿、手动 Ctrl+G、Plan 模式、`UserPromptSubmit`、用户提问与权限确认在同一次闭环中验证。
原生 CLI 实验通过 `KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY` 显式启用。

## 7. 原生终端与协议投递的后续规划

终端负责用户交互，程序投递可以通过同一会话的控制接口完成。应分别验证界面、发送通道和处理时机。切换到 ACP（Agent Client Protocol）本身不保证忙中收件、幂等、可撤销或权限继承。已有会话继续使用原入口，禁止并行启动两个执行者写入同一段历史。

| Harness | 已有路径 | 下一步需要的证据 |
|---|---|---|
| Codex | 当前 TUI 的 App Server 支持普通消息和受控工具结果 | [续接后清空上下文的权限变化已复现](runbooks/codex-plan-mode-exit-recovery.md#批准计划并清空上下文后反复要求确认)。需验证修复可同时保留沙箱、审批策略与接收方 |
| Claude Code | inbox 默认关闭，沿用终端投递和草稿保护 | [免确认会话的子进程投递已做隔离对照](runbooks/prompt-submission-acceptance-reconciliation.md#claude-code-免确认会话的隔离对照)。需验证看板来源、去重和恢复 |
| Antigravity | 仍由 PTY 启动与续接。已隔离验证独立 ACP 会话 | 共享服务能否向同一活跃 TUI 投递并取得原生接受证据。新会话另验串行投递和重启后的实际权限 |
| OMP | 可选 TUI 或 ACP，当前 ACP 请求在忙时拒绝并发提交 | 区分 Follow-up 入队、实际接受、撤销和中断后的处理 |

### Antigravity 1.6.1 的隔离实测

在 macOS 上隔离 HOME、配置、关系账本和工作目录，阻断外网，用合成消息运行真实 CLI。独立 ACP 的
`authenticate` 接受占位 API key，足以观察本地会话和历史。实验没有取得模型响应，也没有使用真实登录或任务。

| 入口 | 观察结果 | 对看板的影响 |
|---|---|---|
| [共享 Server](https://antigravity.google/blog/agent-view-in-antigravity-cli/) | `--server` 与 `--print` 或流式标准输入组合均被 CLI 拒绝，指定会话 ID 也一样。共享服务要求已保存的 CLI 登录 | `--server --conversation <id> -i` 走交互入口。尚未验证有登录时能否同时保留原 TUI 草稿、锁定同一执行者并取得逐条回执 |
| [Headless](https://antigravity.google/docs/cli/headless/) | 单独启动需登录。无效会话 ID 返回找不到会话 | 可单独验证长驻流式进程。不能用已有 ID 另起执行者向活跃历史写入 |
| [ACP](https://antigravity.google/docs/ide/extensions/acp/) | 新建、重启后列举和载入均可用。`session/load` 回放历史，`session/resume` 在样本中没有回放。`agy --server acp` 能新建会话，此时共享服务仍报告 inactive | 只证明独立 ACP 会话可用。不能据此宣称附着到共享 TUI |
| [原生钩子](https://antigravity.google/docs/hooks/) | ACP 的 `PreInvocation` 通过 `injectSteps.userMessage` 追加独立消息，实时和重载都可见。即使钩子终止模型调用也会留下消息 | 可研究下一次调用前补充上下文。钩子需等已有调用触发，不能独自唤醒空闲会话，不满足严格等回合结束的投递 |

[Sidecar 的 `agentapi send-message`](https://antigravity.google/docs/sidecars/) 属于 App 提供的接口。官方说明 CLI 不运行 Sidecar。

钩子对照组的原生转录中，普通输入与追加输入都是 `USER_INPUT`。普通输入的来源为 `USER_EXPLICIT`，
追加输入为 `SYSTEM_SDK`。两组追加消息都带有步号，没有独立消息 ID。来源可以辅助分类，无法单独证明发送者或具体投递。

问答追踪从记录源和类型同时判断。尾部增量、反向补读与完整恢复都跳过 `SYSTEM_SDK` 的 `USER_INPUT`，
防止附加上下文占用回答步号，或让待答问题被判定为已经中断。该规则只作用于问答追踪，原生记录仍保留。
同一步号的真实工具回答仍能解除待答，后续 `USER_EXPLICIT` 输入仍可开启新回合。
已用合成转录覆盖并行工具、回答步号和更晚步骤。真实 CLI 在等待回答时能否产生这种插入顺序尚未验证。

### ACP 的回执与恢复约束

1. 相同正文用两个不同请求 ID 提交，重启后再复用第二个 ID 提交，逐次载入得到 1、2、3 条。回放保留尾部空白，未返回对应请求 ID。不能用 JSON-RPC ID 防重，也不能仅按正文确认。
2. 在 A 未返回时提交 B，收到 A 的 `end_turn`，再取消得到 B 的 `cancelled`。连续两次载入都只看到 A。续接并提交 C、在回包前关闭进程，再次载入时 A、B、C 都在历史里。取消或暂时缺失均不能证明未写入。写后未知仅只读补证，不重投、不切回终端。
3. 显式切到 Plan 并收到模式变化通知后，重启再载入或续接时返回的当前模式是 default。实测仅覆盖协议报告的模式。执行范围、审批策略与实际审批请求仍需独立验证。

现有会话保留原入口。新会话若试用 ACP，应由看板串行持有发送资格，记录写前意图和逐条身份，区分原生入史与模型处理。
接入前还需在独立登录环境验证草稿、人工待答、撤回、过期、Stop、断线和重启后的权限。不得扩大权限、代发草稿或重复写入。
切换默认通道、迁移已有会话和改变收件策略均需另行决定。
