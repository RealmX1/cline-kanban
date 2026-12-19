# Codex 恢复会话后的计划模式退出

当恢复后的 Codex 仍能聊天，但 Shift+Tab 无法退出 Plan mode 时，打开当前会话的「终端工具与更多信息」，点击「退出计划模式」。紧凑终端头部也提供同一操作。入口覆盖主会话与侧会话，作用于当前选择的会话。

此操作切至 Default，不提交输入框草稿、不批准计划、不启动模型回合，也不重启进程。用户仍需自行发送下一条指令。任务的 `startInPlanMode` 启动偏好不变。

## 批准计划并清空上下文后反复要求确认

需要先区分两个动作。本页的「退出计划模式」作用于当前 thread。Codex TUI 的「批准计划并清空上下文」会用批准的计划启动新 thread。界面出现 Default 只能说明协作模式发生了变化。判断权限是否改变，需要分别比较以下三项。

| 观察项 | 要核对的事实 |
|---|---|
| 协作模式 | Plan 或 Default，是否已进入实施回合 |
| 执行范围 | 生效的沙箱或权限配置，允许写入的目录及网络范围 |
| 审批策略 | 生效的 approval policy、审批交给谁、弹窗对应哪个请求和工具 |

参见 [Codex 的沙箱与审批说明](https://learn.chatgpt.com/docs/agent-approvals-security)。看板的 bypass 在受管宿主上对应 `never` 与 `danger-full-access`。[历史同型问题及宿主默认值修复](../codex-configuration-writers-and-sync.md#新原生会话的权限继承)记录过从全访问切换到 `on-request` 与 `workspace-write` 的情况。旧 thread 的单独覆盖不足以证明新 thread 生效值。

### 受管续接后清空上下文会改变权限

**2026-12-19 已在两个版本的隔离 TUI 中复现双向变化。** 在修复并验证前，依赖当前权限的受管续接会话优先使用普通批准。
若已清空，先检查新 thread 的实际沙箱、审批策略与审批接收方，再继续需要这些限制的操作。
看板上的启动档位和宿主默认值都不能代替新 thread 的有效设置。

实验使用 macOS、独立 HOME 和 CODEX_HOME、回环模拟模型以及真实 Codex 0.174.0 和 0.178.0。
每版各跑 19 组。通过任务启动参数、`config/read`、`thread/start` 请求响应、实施回合 `turn_context`
和隔离目录内的无害写入核对行为。表中为代表性对照，未读取实际用户会话。

| 入口和条件 | 批准后的观察 |
|---|---|
| 受管续接，免确认，可信目录，清空 | 两版都从 `never` 与 `danger-full-access` 变为 `on-request` 与 `workspace-write`。工作区外写入触发人工审批。新工作树完成目录信任后也可复现 |
| 受管续接，显式只读并要求审批，本地默认宽松，清空 | 两版都从 `on-request` 与 `read-only` 变为 `never` 与 `danger-full-access`。隔离工作区以外的测试文件在没有审批窗的情况下写入成功 |
| 受管续接，指定人工审批，本地配置为自动评审，清空 | 两版都出现审批接收方由 `user` 变为 `auto_review`，执行范围从只读扩大到工作区可写 |
| 受管续接，启动选择自动评审，本地没有相应覆盖，清空 | 0.174.0 转为人工审批。0.178.0 保留自动评审。此差异无法解决上面几种变化 |
| 受管新建后清空、普通批准、仅退出计划模式 | 新建组换线程后保留所测设置。普通批准与仅退出均保留原线程，免确认对照未出现审批窗 |

### 发生位置

- 在 [0.174.0](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/tui/src/app/session_lifecycle.rs#L1534-L1611) 和 [0.178.0](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/tui/src/app/session_lifecycle.rs#L1569-L1659) 中，清空操作创建新 thread。新会话重新加载配置，运行期仅带入显式覆盖。见 [0.174.0 配置路径](https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/tui/src/app/new_session.rs#L174-L249) 和 [0.178.0 配置路径](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/tui/src/app/new_session.rs#L220-L297)。
- 看板受管续接将权限参数用于宿主默认与旧 thread 的恢复校验，但组装 TUI 参数时移除了这些覆盖。清空时，TUI 根据本地配置重新计算权限，通过 `thread/start` 显式覆盖宿主默认。实验中 `config/read` 与旧 thread 都正确，偏差已经出现在新 thread 的创建请求里。直接连接显式 remote、客户端缺少权限参数时也观察到了覆盖。
- 旧的[异常退出恢复实验](codex-abnormal-exit-native-conversation-recovery.md)验证会话身份。新矩阵复现了同型症状，尚不能断定用户当时每个提示的实际来源。自动评审仅验证到请求路由，未验证真实模型的裁决。

### 修复方向与回归要求

优先在隔离实例验证续接与分叉的 TUI 能否保留本次任务已经解析的有效权限参数。检查 CLI 对参数位置的要求、配置覆盖顺序、
额外目录和显式更严格的限制，保留旧 thread 的恢复校验。不要硬编码免确认、改写用户配置或自动信任目录。
分叉、会话中途手动调整权限、补丁与动态权限审批、MCP 交互仍未覆盖。这些路径需要单独验证。

1. 隔离 HOME、CODEX_HOME、SQLite、关系账本和工作目录，使用回环模拟模型与合成任务。在上述两个版本分别从看板受管 TUI 以 Plan 起步，覆盖 bypass 与需要审批两档。另测 profile 来源、显式 remote 和续跑，分别记录，避免混用启动环境。
2. 在相同起点分别执行普通批准、批准并清空、仅退出计划模式。记录切换前后 thread ID、权限相关启动参数、`config/read`、`thread/start` 请求和响应，以及首个实施回合的 `turn_context`。仅保留必要的脱敏字段。重复续接新 thread，确认实际权限及计划归属。
3. 用同一组无害操作核对是否发生确认、具体请求类型及接收方。宿主默认已改变时查启动映射、配置覆盖和 profile。默认正确而请求不同则查 TUI。请求正确而实际收紧则查服务端策略。两项均未变化时分辨工具独立审批、计划确认、交互提问与命令授权。
4. 验收要求新 thread 继承授权范围内应生效的执行和审批设置，普通退出保持同一 thread。显式更严格的限制必须保留。不能仅凭未弹窗就判通过，也不能用强制放宽权限消除提示。

## 原生协议与结果

服务端绑定 workspace、宿主任务、运行代次及原生会话 ID；拒绝已结案任务、过期身份和错误端点。确认目标 thread 已加载、执行目录一致后，通过 `thread/resume` 读取设置，再以 `thread/settings/update` 设置 Default，保留模型与推理档，并用 `developer_instructions: null` 交还原生默认指令。

操作不依赖 `collaborationMode/list` 或终端文字。运行中的回合与原生待答问题必须先结束或中断；接口不会替用户作答。

- `exited`：写入后已从原生设置确认 Default。
- `already_default`：原本已是 Default，未写入。
- `rejected`：本次未请求写入，原因显示在提示中。
- `unconfirmed`：写入可能已经发生，但结果未能确认；重试会先读取当前状态。

连接故障时最多重连一次。写入可能发生后只读补证，避免重复覆盖用户随后选择的模式。会话在请求中途停止、重启或 Rewind 时，旧请求不会更新新身份，也不会在新会话显示成功提示。

## 调查与验证边界

本机真实 Codex 0.168.0 的隔离验证通过代理返回空模式列表，重现了恢复后 Shift+Tab 无效，再使用新操作退出。验证确认 TUI 同步、含中文/英文/多行/连续空格的草稿逐字提交、下一回合使用 Default，以及退出后不再发送回合、重启原生宿主仍保持 Default。模型、推理档、审批与沙箱设置保持一致。

原生提交会裁去整段末尾空白，因此草稿样本以可见字符结尾，内部保留行尾空格；此规则独立于模式切换。用户现场「Shift+Tab 提示也消失」的原因尚未确证，不能仅据提示缺失判定模式列表状态。

原生验证使用隔离 HOME、CODEX_HOME、CODEX_SQLITE_HOME 与本地 Responses 模型服务，不调用外部模型：

```sh
KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY=/absolute/path/to/codex \
KANBAN_CODEX_PLAN_MODE_EXIT_EVIDENCE_DIRECTORY=/absolute/persistent/evidence-directory \
npm run test:guarded -- --project runtime-integration \
  test/integration/codex-native-conversation-plan-mode-exit.integration.test.ts
```

Web 组件测试和 Playwright 分别覆盖重复点击、切换会话、只读/忙碌门禁，以及桌面/手机完整工具栏与 Focus View。真实部署后的菜单与原生控制宿主接线仍需由部署后验证核对。
