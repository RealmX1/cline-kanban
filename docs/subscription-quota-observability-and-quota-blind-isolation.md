# 订阅配额速率预测可观测性与 Quota-Blind 硬隔离（`f5026`）

本文记录面向 **授权编排器（Orchestrator / Quota Advisor）**、**Kanban GUI** 及 **外部聊天通道（Discord / Slack / Generic Webhook）** 的编码 Agent 订阅配额可观测性架构，以及对所有 **Working Agent** 保持零暴露的五层 Quota-Blind 硬隔离契约。

## 1. 动机与设计原则

- **动机**：多设备协作中缺乏统一的订阅配额节拍与 `ResetCredit` 临期提醒，易错过刷新/重置窗口（源起 `c815a` 错过 Codex `ResetCredit #1`）。
- **核心边界**：
  1. **零 LLM 确定性控制面**：采集、在线 $\alpha_{\text{sec}}$ 标定（冷启动 `< 3` 个有效样本严格使用先验值）、双口径速率预测（剔除轮询静默空跑段）、多层嵌套窗口评估（含三层窗口中 `intermediate ↔ secondary` 校验）、滞回门控（仅在样本时间戳推进时累加滞回计数，只读查询绝不推进状态机）与多设备去重全部在本地运行时 `SubscriptionQuotaForecastService` 内确定性执行。
  2. **抗噪条件显现**：仅当顶层硬约束（Codex / Claude / AGY 为周限 `weekly`；Kimi 新版为月限 `monthly`）的剩余容量相对于所有剩余次级窗口组合上限之比 $\rho = C_{\text{rem,sec}} / \max(R_{\text{top}}, \epsilon) \le k_{\text{on}}$（$k_{\text{on}} \in [1.5, 2.0]$，默认 `1.75`，滞回退出 $k_{\text{off}} = k_{\text{on}} + 0.20$，残余下限 $R_{\min} = 5\%$），或存在临期 `ResetCredit`（24h / 6h / 1h 独立旁路，超过 2h 过期的观测自动降级为 `unavailable` 且不误报）时才激活呈现；`suppressed` 态下门控投影彻底省略数值细节，GUI 顶栏药丸完全不渲染（人类操作者可随时在 Settings 对话框「订阅配额」分区修改开关、门槛、Webhook 与查看原始诊断）。
  3. **绝不自动消耗手动重置券**：`redeemableByHumanOnly: true` 为结构硬不变式，不接入任何重置券消费写接口。
  4. **绝对 Quota-Blind Working Agent 隔离**：基于近期前沿 SOTA 实证（Context Rot、Context Anxiety、Budget Dread 辅证、RHB 环境加固降作弊 87.7%、BAGEN 自预算失能），确保 Working Agent 零接触账号级订阅配额信息。

## 2. 供应商只读探针（移植适配自 `orca` MIT 采集策略）

全部位于 `src/subscription-quota/probes/`，纯 Node 22 实现、严格只读（绝不刷新/轮换 OAuth token，绝不触发计费对话）：

| 供应商 | 主路径与回退 | 关键生产避坑点 |
|---|---|---|
| **Codex** (`codex-quota-probe.ts`) | 被动 rollout JSONL `token_count.rate_limits`（仅接受 30 分钟内新鲜样本，经内存回调直通配额控制面）+ 主动 `codex app-server` `account/rateLimits/read` + RPC 缺 `rateLimitResetCredits` 时只读补调 `GET wham/rate-limit-reset-credits` | 按 `windowDurationMins` 区分周限与 5h；区分 RPC 省略券字段（需补调）与显式 `availableCount: 0`（权威清零）；对子进程 `stdin` 注册错误监听防止提前退出触发未捕获 EPIPE；显式剔除消费重置券写路径。 |
| **Claude Code** (`claude-quota-probe.ts`) | 被动 `statusline` stdin（`kanban quota-observer ingest-claude-statusline` 单向窄写通道）+ 低频 OAuth `GET /api/oauth/usage`（凭据优先读 `.credentials.json`，macOS 自动只读回退 Keychain `Claude Code-credentials`） | 优先从凭证/JWT 提取跨机一致账号指纹；支持常规 `seven_day` 与 `fableWeekly` 双池；429 `Retry-After` 在 `statusline` 刷新后仍持续生效；绝不代刷凭证或改写 Keychain。 |
| **Kimi Code** (`kimi-quota-probe.ts`) | 只读 `<KIMI_HOME>/credentials/kimi-code.json` → `GET ${KIMI_CODE_BASE_URL ?? 'https://api.kimi.com/coding/v1'}/usages` | 从 JWT `sub`/`user_id` 提取跨机一致指纹；令牌过期返回 `delegated_refresh_required` 并沿用 stale policy，绝不轮换 refresh token 导致活会话登出；同时按套餐标识（`ANDANTE`/`MODERATO`/`ALLEGRETTO` vs 新版）与重置跨度动态区分月限与周限。 |
| **Antigravity** (`antigravity-quota-probe.ts`) | `agy usage --json`（兼容 print-mode `command.data.groups` 与直接 JSON） | 按模型组拆分为独立池（如 `"Gemini Models"`、`"Claude and GPT models"`），跳过 `disabled === true` 桶，探针与 Leader 选举共享统一 `accountFingerprint` 计算，检测疑似模型回合即进程级熔断。 |

### Claude Code `statusline` 被动摄取接入示例

如需零额外 OAuth 请求实时摄取 Claude `five_hour` / `seven_day` 配额，可在 `~/.claude/settings.json` 中将现有 `statusLine` 命令通过管道抄送一份到只写入口（不打印任何配额到 stdout，不影响 Working Agent 上下文）：

```json
{
  "statusLine": {
    "type": "command",
    "command": "tee >(kanban quota-observer ingest-claude-statusline >/dev/null 2>&1) | <your-existing-statusline-command>"
  }
}
```

## 3. 五层 Quota-Blind 硬隔离防线

1. **L1 存储与契约隔离**：状态、设置、Webhook 凭据与按端口隔离的能力令牌文件（`observer-capability-token-port-<port>`，关闭时校验内容归属后再删除，防止多实例互相误删）独立存于 `~/.cline/kanban-quota-control-plane/`（目录 `0700`、文件 `0600`）；`task-agent-conversation-model-token-usage-journal-recorder.ts` 不再把 `codexRateLimitPrimaryUsedPercent` 写入 agent 可读诊断日志；`RuntimeTaskSessionSummary` 与 `RuntimeLiveTaskResourceUsageSnapshot` 零配额字段；共享 WebSocket 仅广播 `{ type: "subscription_quota_forecast_updated", revision }`（零数值、零可见性标志），浏览器收到后通过经鉴权的 tRPC 拉取。
2. **L2 环境变量强制清洗**：`QuotaObserverCapabilityTokenManager` 仅在运行时内存与 `0600` 端口隔离文件持有随机 256-bit 能力令牌，绝不写入 `process.env`；`buildTerminalEnvironment`（PTY）与 `acp-client-connection-runtime.ts`（ACP）均经 `scrubQuotaControlPlaneEnvironmentVariables` 剥离全部配额控制面变量。
3. **L3 分级鉴权控制面与只读隐藏 CLI**：
   - **只读门控观察者接口**（`quotaObserverReadOnlyProcedure`，仅 `subscriptionQuota.getGatedForecast`）：接受经服务端验证的浏览器人类会话（远程/口令模式强制要求经口令验证签发的 HttpOnly `kanban_session` Cookie；本机无口令模式要求随 HTML 壳或 `/api/runtime/ws` 握手签发的每启动随机 HttpOnly `kanban_local_ui_session` Cookie + 受信任本机/配置浏览器 Origin + 浏览器会话绑定 page-load nonce + 无任何 CLI 声明头或内部 CLI Bearer Token），或合法的 `x-kanban-quota-observer-token`；开启远程访问 passcode 保护时，observer token 仅允许访问 `GET /api/trpc/subscriptionQuota.getGatedForecast`，访问其他任何 `/api/*` 路径一律 `403`。
   - **人类操作者管理接口**（`quotaHumanOperatorAdminProcedure`，含 `getDiagnosticsSnapshot` / `refreshNow` / `getSettings` / `saveSettings` / `listNotificationChannels` / `saveNotificationChannel` / `deleteNotificationChannel` / `testNotificationChannel`）：仅允许上述已验证的浏览器人类会话访问，observer token 与 Working Agent 均返回 `FORBIDDEN`。
   - **跨实例同步接口**（`subscriptionQuotaPeer.readLocalObservations`）：仅限已配对对等实例经 `peer_runtime_direct` 调用，拒绝普通浏览器与 CLI。
   - **隐藏 CLI**：`kanban quota-observer` 仅保留 `advisory`（门控只读）与 `ingest-claude-statusline`（单向写入），不出现在 `kanban-command-reference.md` 与 `task` CLI 中。
4. **L4 静态门禁 + 运行时出口防火墙**：`biome.json` 在完整保留 `src/commands/**` 原有 `dd2db` 边界规则与 `@clinebot/*` 禁令的前提下，禁止 `src/prompts/**`、`src/terminal/agent-session-adapters.ts`、`src/acp-client-session/**`、`src/commands/**/*.ts`（除 `quota-observer.ts`）导入 `src/subscription-quota/**`；运行时在 `managed-task-prompt-delivery-coordinator.ts` 与全部程序化/CLI/跨实例提示词与卡片字段写入入口（含 `applyKanbanCliTaskBoardMutation`、`updateTaskCardFieldValues`、`renameCurrentTask`、`reportTaskConversationSession`、`startTaskSession`、`mutateTaskPromptDeliveryQueue` 等）统一执行 `scanOutboundWorkingAgentPromptForQuotaLeakage`（覆盖中英文自然语言、内部接口标识符以及多行/紧凑序列化的 `quota-observer advisory` JSON 快照；仅对经验证浏览器人类会话放行，并保证人类 GUI 建卡的 `session_startup` 在 PTY/ACP 正常投递）。
5. **L5 同 UID OS 边界声明**：L1–L4 消除结构性泄漏、CLI 滥用、环境变量继承与提示词误转发；在**本机无口令且同 OS UID** 下运行 `bypass_all_permission_prompts` 的极端对抗性 shell 仍具同 UID 进程权限（可模拟浏览器握手或直接读同 UID 文件），需结合 `--passcode` 口令门禁或二期 Seatbelt/独立 UID 沙箱收紧。

## 4. 跨设备去重与外部聊天通知

- **多设备协调**（`peer-subscription-quota-coordinator.ts`）：仅经 `peer_runtime_direct` 开放 `subscriptionQuotaPeer.readLocalObservations`（`read` 档）；同一 `(providerId, accountFingerprint)` 仅在具备有效本地凭证的在线已配对实例中选举 `persistentKanbanInstanceId` 字典序最小者作为唯一主动轮询与通知主节点（5 分钟租约 + 失联接管）；失败合并保留旧 `sampledAtEpochMs` 不掩盖陈旧观测，权威全量快照可清理已移除池、禁用窗口与已消耗重置券。
- **外部聊天推送**（`external-quota-notification-dispatcher.ts`）：内置纯 Node 22 `fetch` 的 Discord Embed、Slack Block Kit 与 Generic JSON Webhook 适配器，仅由 Leader 发送；按状态跃迁与 `ResetCredit` 跨档（`warn_24h` → `urgent_6h` → `critical_1h`）驱动，按 `(channelId, providerId, accountFingerprint, poolId)` 粒度独立冷却且允许临期券覆盖普通冷却；失败任务进入持久化重试 outbox，并在写回投递状态时从磁盘重读通道列表执行局部合并，绝不复活并发删除的通道。
