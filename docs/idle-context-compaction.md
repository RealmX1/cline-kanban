# 主会话用量与空闲压缩

任务卡上的 Context ≈266k 表示最近一条可确认的主会话模型输入约为 266,000 tokens，可能尚未计入刚刚生成的回复。Codex 的输入已经包含命中缓存的部分。Antigravity 和 Claude Code 按各自协议合并输入与缓存。ACP 直接展示 usage_update 报告的窗口占用。悬停查看精确数值和采样时间，只有可靠来源提供窗口时才展示容量。无用量时隐藏。短暂读不到新用量时保留上次可靠观测，压缩、回退或切换会话后清除旧值。进程已退出时显示末次样本，取消阈值高亮。手动压缩后保留原有 Compacted 提示，等待下一次可靠用量。

在运行时设置的 Idle auto-compaction 区选择 Off、Dry run 或 Enabled。默认关闭，卡片照常显示。关闭时也可调整普通和保守阈值。试运行会做资格检查和已启用的辅助判断，只在账本记录结果。保持运行中的原生压缩上限不变。

- 只在主会话存活、已交还用户 review、无人待答且缓存仍可能有效时评估。默认在预计缓存到期或进程可回收的较早时间前 6 分钟触发，另有显式空闲时间时取最早。时间按实测下界估算，不保证命中。
- 能原会话无损回退的已测版本按普通最低用量评估，默认 250,000。单独配置该 Agent 的最低用量时，使用该值。
- 仅分支可恢复、回退有损、恢复能力缺证和未知均用保守档。取普通最低用量与 Conservative minimum tokens 两者中较大值，后者默认 350,000。确定性检查与辅助 AI 都须通过。只允许本地判断、无法获得末条回复或分类不确定时均跳过。
- 执行前重查回合、策略与原生用量。Codex 经独享控制端点请求手动压缩，保留草稿。Antigravity 仅在输入框确认空白时发送 /compact。等待原生完成证据，手动压缩不会重置为新一轮热缓存。程序不执行回退，不触碰真实工作区文件。

## 回退验证记录（2026-12-17）

使用本机原生客户端、隔离 HOME 及工作目录、假凭据和仅回环的模型服务。合成两轮对话，首轮让工具返回独有内容，末轮写入独有回复。分两次测试压缩后立即回退和追加一轮再回退。回退后发探针，再退出、恢复并继续一轮。检查发给模型的实际历史前缀是否保留用户、助手和工具输入输出，且无摘要或回退丢弃的追加轮。这里只验证上下文，不保证缓存命中、服务商行为或文件回滚安全。

| 客户端 | 路径 | 立即 / 追加一轮 / 重启后 | 判定与策略 |
| --- | --- | --- | --- |
| Codex 0.172.0、0.180.0 | app-server 手动压缩，按压缩轮 ID 执行 thread/revert | 三项均保留前缀，按末轮 fork 也通过 | 原会话无损，普通档。仅对会话与代次匹配、启动二进制与三项无损实测证据一致的受管端点生效。旧端点缺证时使用保守档 |
| Antigravity 1.5.32 | Neon 模型标识，PTY /compact，/rewind 选择 /compact | 三项均保留完整前缀，含 read_file 结果 | 原会话无损，普通档。仅限已测 Neon 模型，其他模型只显示用量 |
| Claude Code 2.1.331 | /compact，/rewind 选择 /compact 并 Restore conversation | 三项均保留摘要，缺最早输入和工具结果。按原会话 fork 也未完整恢复 | 回退有损，保留原生管理，看板跳过 |

**Codex 复测**。使用与原生模块匹配的 Node 22。执行下列命令，确认 3 项均运行且通过。对照为压缩前的独立分支，只忽略动态生成的开发者消息传输 ID。历史内的角色、消息内容和工具调用关联均参与比较。该验证使用原生 RPC，不保证双 Esc 的回退菜单能选到相同边界。

```sh
codex --version
KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY="$(command -v codex)" npm test -- test/integration/codex-manual-compaction-recovery.integration.test.ts
```

**交互式复测**。在临时 HOME 中分别启动 PTY，外连仅允许回环，禁用账号凭据和原生配置继承。Claude Code 使用独立 CLAUDE_CONFIG_DIR、ANTHROPIC_BASE_URL 和合成 API key，回环服务实现 Messages 流式响应。Antigravity 使用 AGY_LLM_GATEWAY_URL、合成 AGY_LLM_GATEWAY_API_KEY、AGY_LLM_GATEWAY_MODELS=gemini-4-neon 和 AGY_LLM_GATEWAY_WIRE_PROTOCOL=openai，回环服务实现 Chat Completions。只读临时文件，避免回退时连带改动文件。

1. 发送 FIRST_MARK，让模型调用 Read 或 read_file 读取内容为 TOOL_MARK 的临时文件，随后响应 ACK_MARK。发送 LAST_MARK，响应 REPLY_MARK。
2. 输入 /compact，保存压缩请求中的原始历史前缀，压缩回复固定为 SUMMARY_MARK。在第二组追加 DISCARD_MARK，确认请求已切换到摘要。
3. 按表中方法回退，清空自动填回的 /compact 草稿后发送 PROBE_MARK。重启客户端并以 --continue 恢复，发送 COLD_MARK。
4. 对比两次请求与步骤 2 的完整历史。Antigravity 两组的前 7 项均逐项相等。Claude Code 两组在界面能看到旧消息，实际请求仍包含 SUMMARY_MARK 且缺 FIRST_MARK、TOOL_MARK。另测 --resume 与 --fork-session 后的首个请求，结果同样有损。无法取得请求或无可选边界时记录未知。

新二进制先按保守档运行。按实际安装绝对路径执行上述三项行为测试，全部通过后核对文件摘要，更新 codex-compaction-recovery-evidence.json 中的记录，再设 KANBAN_CODEX_EXPECT_MEASURED_RECOVERY=1 复跑验证。协议有回退方法不保证回退无损。此保护只决定空闲压缩的阈值与就绪检查，不限制热分身或 Hook。
