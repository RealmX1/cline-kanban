# 审核者 harness 说明

`scripts/launch-rvf-reviewer.mjs` 固定了下面这些参数与解析规则。外部 CLI 改了参数或输出格式时，改脚本和 `test/agent-skills/simplified-rvf-reviewer-launcher.test.ts`，不在 SKILL.md 里加绕法散文。以下事实于 2026-12-01 实测。

## 环境

- 清理会话身份类变量，清单与仓库两份真源对齐，测试逐项校验：`src/terminal/kanban-task-agent-session-work-unit-identity-environment.ts` 的擦除清单（含 `CLINE_KANBAN_*`、`KANBAN_PROJECT_PATH`、`KANBAN_HOOK_*`），以及 `src/core/kanban-cli-invocation-environment-actor-claims.ts` 的 CLI 行动者声明清单（含 `CODEX_TOOL_CALL_ID`、`CURSOR_CONVERSATION_ID`）。另清 `CLAUDECODE`、Claude Code 的会话、子会话与任务列表变量、Codex 沙箱标记、`TMUX`/`TMUX_PANE`、`GIT_DIR` 等仓库定位变量，并剥离 `KANBAN_ALLOW_FULL_TEST_SUITE`、强制注入 `KANBAN_RVF_REVIEWER_SESSION=1`（确保宿主机测试护栏拦截审核席误跑全量套件与真实浏览器 E2E）。
- 保留 `KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH`、`KANBAN_RUNTIME_HOST`/`PORT`、`CODEX_HOME` 与各家登录、provider 配置。3b762 一并清掉 CLI 路径后，两席把「找不到 CLI」误报成了缺陷。审核者查 Kanban 时用 `--project-path` 指定项目。
- 每次调用前后各算一次工作树指纹：HEAD、status、暂存区与工作区相对 HEAD 的完整 diff（`--full-index`，避免共享对象库增长让缩写 OID 变长而误报）、未跟踪文件内容（软链取链接目标）。前后不同就在席位表里标出，它不区分改动来自审核者还是其他进程，也不覆盖 ignored 路径（例如软链到主仓库的 `dist`）和工作树外的写入。

## 交付判定与席位表

`resume` 仅用于中断恢复，已有报告拒绝覆盖。成功交付后的[可选追加](after-review.md)复用原生续接和交付判定，独立存放，不走原席写回、指纹及缓存更新。

- 交付要求：退出码为零、看到回合完成事件（Codex `turn.completed`，Antigravity 与 Claude 的 `result`）、没有 CLI 错误、报告非空。退出为零但没有报告，按中断处理。
- 额度、登录、认证失败记为 `unavailable`，只对 CLI 自己报的错误与 stderr 判断；报告正文与 agy 被拒命令的文字里出现额度、401 等词都不算。
- 席位表的耗时是各次调用运行时长之和，不含中断到续接之间的空闲。用量或费用缺了某次调用时显示「≥」，全部未知显示 unknown，不记作 0。
- 启动器在子进程结束前退出时，`resume` 从已落盘的输出补回会话 ID，以当前工作树补算那次调用的结束指纹，并把它记为中断。
- `node "$L" seats [--exclude-model <model>] [--force-recheck-seat] [--json]` 只读列出各席动态解析的默认/补位模型、模型来源（`dynamic` / `fallback`）、配置滞后提示、本机禁用、PATH 可达性与按席位+模型隔离的临时不可用缓存状态；传入 `--exclude-model` 时按模型家族排除主 Agent 自审，并自动推荐 ≥2 席异模型组合（跨 provider 优先，不足时优先从未入席可用 provider 补入当代不同模型家族）。动态模型探测缓存默认 10 分钟（`~/.cline/kanban-test-ephemeral/rvf-model-discovery-cache.json`，可用 `KANBAN_RVF_MODEL_DISCOVERY_CACHE_PATH`、`KANBAN_RVF_MODEL_DISCOVERY_TTL_MS`、`KANBAN_RVF_MODEL_DISCOVERY_TIMEOUT_MS` 覆盖），离线或探测失败自动回退到当代基线常量。本机长期不用的席位可写入 `~/.local/share/cline-kanban/rvf-reviewer-preferences.json`（可用 `KANBAN_RVF_REVIEWER_PREFERENCES_PATH` 覆盖）的 `disabledSeats`（对象或字符串数组）；命中禁用时 `launch` 直接落盘 `unavailable` 且不写临时缓存，传 `--force-recheck-seat` 可临时复探并跳过模型缓存。

## Codex · 默认模型（跟随 CLI / `~/.codex/config.toml` 配置）

- 启动：`codex exec -c project_doc_max_bytes=65536 --json -o <last-message> -s workspace-write -C <工作树> <prompt>`。默认不写死 `-m` 与 `model_reasoning_effort`，直接沿用本机 Codex 默认配置（例如 `~/.codex/config.toml` 中的 `gpt-6.3-astra`），并优先选用版本高于 `PATH` 的受管二进制 `~/.codex/packages/app-server-daemon/current/bin/codex`。脚本只读解析 `$CODEX_HOME/models_cache.json` 计算最高当代版本（按 `[major, minor]` 严格过滤）：**已彻底移除上一代 `gpt-6.2-astra`/`gpt-6.2-sol` 补位硬编码**，仅当缓存中存在同代不同模型家族（如未来同属最高当代的另一家族）时 `--profile backup` 才提供 Codex 补位，否则直接报错并引导改用其他可用 provider 的当代异家族补位（如 `agy --profile backup`）。若 `config.toml` 固定了低于缓存最高当代的旧模型，`seats` 会输出配置滞后提示。也可传 `--model` / `--effort` 显式覆盖，`resume` 会沿用 `meta.json` 记录的实配模型与 effort。
- 本仓库的 AGENTS.md 超过 Codex 默认的 32 KiB 项目说明预算，不加 `project_doc_max_bytes` 会被截断（事件流里出现一条 `type: "error"` 的 item，只是警告）。
- `--json` 事件：`thread.started.thread_id` 是会话 ID，`turn.completed.usage` 给 token（`input_tokens` 含缓存），`-o` 文件是最后一条消息。顶层 `type: "error"`（例如流式重连）只记为警告，`turn.failed` 才算失败。事件里没有模型，实测模型与 effort 读该会话 rollout（`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl`）的 `turn_context`。
- 续接：`codex exec resume -m … -c … -c sandbox_mode="workspace-write" --json -o <file> <id> <消息>`。`resume` 不接受 `-s`。
- workspace-write 沙箱无网络且在 macOS Seatbelt 下阻断 Chromium / WebKit 所需的 Mach 端口与 LaunchServices 注册（`MachPortRendezvousServer`、`HIServices._RegisterApplication`），写仓库外目录、SQLite 锁与本地端口监听可能报 EPERM，启动 Chrome / Playwright / `chrome-headless-shell` 会在启动或退出阶段触发 `SIGABRT`/`SIGTRAP`（即便加 `--single-process` 绕过部分启动失败，退出仍会 `SIGTRAP`）并在宿主机弹出「意外退出」窗口。脚本在 codex 席的 prompt 与续接消息末尾附一段运行环境说明，明确禁止在沙箱内启动真实浏览器（含 `npm --prefix web-ui run e2e`、`playwright test`、`chromium.launch` / `webkit.launch` 及拉起真实浏览器的 `test/integration/` 用例；不涉及审核内容）；审核者据此报的 EPERM 等沙箱失败或记入「未检查部分」的真浏览器核验项，由主 agent 在沙箱外复现与补跑。

## Antigravity · 动态当代 Gemini（当前基线：4 Neon · xhigh / 补位 4 Carbon · high）

- 启动：`agy --model <动态解析模型> --effort <effort> --mode plan --settings <会话设置> --output-format stream-json -p <prompt>`。启动器通过只读运行 `agy models`（带 10 分钟 TTL 本地缓存，探测失败或离线时安全回退到 `gemini-4-neon-xhigh` / `gemini-4-carbon-high`）解析原生带版本号 Gemini 模型（排除 orchestrator 与代理 Claude 模型），按数值代际自动跟进最新当代，并在同家族内选择最高可用 effort（`max > xhigh > high > medium > low`）：
  - 默认席（`--profile default`）：当代首选家族最高档（`neon` 优先，当前为 `gemini-4-neon-xhigh`）。
  - 补位席（`--profile backup`）：同代异家族最高档（默认 `carbon` 对照 `neon`，当前为 `gemini-4-carbon-high`；若传入 `--exclude-model <carbon 模型>` 则自动对调选 `neon` 最高档）。
- 模型名已含 effort，传别的 `--effort` 会直接报错；通过 `--model` 覆写且省略 `--effort` 时自动对齐尾部 effort，若显式 `--effort` 与模型尾缀冲突则在启动前拒绝。
- 无头模式不能弹授权：未放行的读文件或命令会被自动拒绝，回合随即以空回复结束，`result.status` 仍是 `SUCCESS`，`result.denied_actions` 列出被拒的权限。过去 Neon 首发几乎必败，主要就是这个原因。脚本把被拒的具体命令写进中断原因；有被拒记录时，已有的半段回复不算交付。
- 会话设置（`--settings`，只对本次会话生效、不落盘）：`trustedWorkspaces` 为用户设置里的列表加上本工作树；`permissions.allow` 放读文件、列目录、搜索类工具（各带 `(*)`、`(**)` 形式）和一组命令。命令规则写成 `command(<程序与子命令>)`，按词前缀匹配，不支持 `*` 通配；`&&` 与管道里每一段都放行时整条命令可以运行。
- 这组命令只表达只读意图，**不是强制边界**：`git diff/log/show --output=<file>` 仍能写文件，`permissions.deny` 不生效，`--sandbox` 会因 `(**)` 规则报错。控制手段是 plan 模式、prompt 约束和工作树指纹。会执行任意程序或会挂起的命令（`rg --pre`、`git grep -O`、`tail -f`、`sed`、`find`）不放行；测试命令会执行候选工作树里的代码，也不放行，agy 席只做静态审核。
- 脚本在 agy 席的 prompt 与续接消息末尾附一段运行环境说明，列出放行的命令。这是运行环境限制，不涉及审核内容。
- stream-json 事件：`init` 带 `conversation_id` 与 `init.model`；`result` 带 `response`、`status`、`error`、`usage`、`denied_actions`。`usage.input_tokens` 不含 `cache_read_tokens`，续接后 `result.usage` 累计了同一会话的前序调用；脚本把两者相加作为输入，并只取最后一次。不报费用。
- 续接：`agy --conversation <id> <同样的参数> -p <消息>`，保留上下文。脚本续接时按当前规则重写会话设置。`--print-timeout` 默认 0，即等到回合结束。

## Claude Code · Opus 5.5 · high

- 启动：`claude -p --session-id <预先分配的 UUID> --model claude-opus-5-5 --effort high --permission-mode <权限档> --output-format json <prompt>`。会话 ID 预先分配，进程中途退出也能续接。
- 权限档可以直接传 Kanban 的 `taskAgentPermissionMode`：`bypass_all_permission_prompts` → `bypassPermissions`，`auto_approve_file_edits_only` → `acceptEdits`，`ask_for_every_tool_use` → `dontAsk`（无头模式不能逐项询问，只收紧不放宽）。bypass 档下「不改源码」只靠 prompt 约束，靠工作树指纹事后检测。
- JSON 结果：`session_id`、`result`、`is_error`、`total_cost_usd`、`usage`、`modelUsage`（键为实测模型）。
- 额度用尽时 `is_error` 为真，`result` 是一句「You've hit your weekly limit · resets …」，脚本记为 `unavailable`。同一额度窗口内不要再派。
- 续接：`claude -p --resume <id> <同样的参数> <消息>`。

## 脚本不可用时

按上面的命令手工启动：先在子环境中清除上述会话身份变量与 `KANBAN_ALLOW_FULL_TEST_SUITE`，并显式设置 `KANBAN_RVF_REVIEWER_SESSION=1`（确保手工审核席同样受全量重型测试与真实浏览器 E2E 护栏约束）；手工启动或续接 Codex 席时，同样在 prompt / 续接消息末尾附带「workspace-write 沙箱禁止启动 Chrome / Playwright / WebKit / `chrome-headless-shell`、`npm --prefix web-ui run e2e` 及拉起真实浏览器的 `test/integration/` 用例，需真浏览器验证项记入未检查部分」的运行环境说明；prompt 和输出文件放工作树外，stdin 接 `/dev/null`，stdout、stderr 分开保存，并自行记录会话 ID、实测模型、耗时和续接次数。汇报里说明本轮没有用脚本，以及原因。
