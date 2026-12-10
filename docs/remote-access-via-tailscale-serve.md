# 经 Tailscale Serve 从其他设备访问 Kanban

这是一份**与机器无关的单机配方**：任何一台跑 kanban runtime 的机器都按同样的步骤，把自己暴露成一个 tailnet 内可访问的 HTTPS 地址。其他设备（Windows、另一台 Mac、手机）的浏览器打开这个地址即可使用。下文用占位符：

| 占位符 | 含义 | 例子 |
|---|---|---|
| `<machine>.<tailnet>.ts.net` | 这台机器在 tailnet 里的 MagicDNS 全名（`tailscale status --json` 的 `Self.DNSName`，去掉末尾的点） | `my-machine.example-tailnet.ts.net` |
| `<kanban-port>` | runtime 在本机监听的端口 | `3484` |
| `<public-port>` | tailnet 上对外的 HTTPS 端口，可以与 `<kanban-port>` 不同 | `3485` |

## 为什么必须是 HTTPS，以及为什么不再用改写 Origin 的反代

- **剪贴板要求 secure context。** 浏览器只在 `https://` 或 `localhost` 页面上提供 `navigator.clipboard`。用 `http://<tailnet IP>:<port>` 访问时，它是 `undefined`：agent TUI 经 OSC 52 发来的复制（例如 Claude Code 里拖选即复制）落不到本机剪贴板，各处「复制」按钮也只能走降级路径。`tailscale serve` 自动签发 `*.ts.net` 证书，不需要自己管证书。
- **不要用改写 Origin 的反代。** runtime 的 WebSocket（包括终端输入输出）唯一的跨站防线是 Origin 校验（`src/server/middleware.ts`）。如果在前面放一个把**任意** Origin 都改写成 `http://127.0.0.1:<kanban-port>` 的反代，这道防线就失效了：浏览器里任何网页都可能连上终端 WebSocket。正确做法是让 runtime 知道「这个 origin 也是我」，也就是 `--additional-trusted-browser-origin`。
- runtime 仍然只绑在 `127.0.0.1`。`isKanbanRemoteHost()` 不受影响，所以不会触发 passcode 门禁：访问控制由 tailnet 本身负责，只有同一 tailnet 的设备能连上。

## 配方

1. 用额外受信 origin 启动 runtime（可重复传多个）：

   ```bash
   kanban --host 127.0.0.1 --port <kanban-port> --no-open \
     --additional-trusted-browser-origin https://<machine>.<tailnet>.ts.net:<public-port>
   ```

   `<public-port>` 是 443 时，origin 写成 `https://<machine>.<tailnet>.ts.net`（不带端口），和浏览器发出的 Origin 头一致。

2. 让 tailscaled 在 tailnet 上提供 HTTPS 并转发到 runtime。这条配置由 tailscaled 持久保存，重启后依然有效，和同一台机器上其他端口的 serve 配置互不影响：

   ```bash
   tailscale serve --bg --https=<public-port> http://127.0.0.1:<kanban-port>
   tailscale serve status   # 确认映射
   ```

3. 在其他设备的浏览器打开 `https://<machine>.<tailnet>.ts.net:<public-port>/`。

自检（在 runtime 所在机器上）：

```bash
# 受信 origin 应返回 200；其他 origin 应返回 403。
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://<machine>.<tailnet>.ts.net:<public-port>' \
  https://<machine>.<tailnet>.ts.net:<public-port>/api/passcode/status
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://evil.example.com' \
  https://<machine>.<tailnet>.ts.net:<public-port>/api/passcode/status
```

撤销：`tailscale serve --https=<public-port> off`，再去掉启动参数。

### 打不开时先排查本机代理软件

设备上开着 Clash / Mihomo / Shadowrocket 之类的代理软件时，`*.ts.net` 常常连不上，浏览器报 `ERR_CONNECTION_CLOSED` / `PR_END_OF_FILE_ERROR`，curl 报 TLS 握手失败。常见原因有三类：

- fake-ip 模式的 DNS 把 `*.ts.net` 解析到 `198.18.x.x`，而不是 tailnet 地址（`100.x.y.z`）。可用 `dscacheutil -q host -a name <machine>.<tailnet>.ts.net` 查看解析结果。
- 浏览器走系统代理时，请求先进了代理，代理连不上 tailnet。
- 浏览器自身维护了按主机名列举的代理白名单（例如 Firefox 的 `network.proxy.no_proxies_on` 只放行了旧机器的 `*.ts.net`），新增机器后未加入白名单也会在 TLS 阶段被代理断开。

解决办法：在代理软件里把 `*.ts.net` 和 `100.64.0.0/10` 设为直连并绕过 fake-ip；若浏览器单独配置了直连白名单，一并放行 `.ts.net` 或目标主机名。只想临时自检时，可以用 `curl --noproxy '*' --resolve <machine>.<tailnet>.ts.net:<public-port>:<tailnet IP>` 绕开代理与 DNS。

### 注意顺序

先部署带 `--additional-trusted-browser-origin` 支持的 kanban，再改启动脚本。旧版本不认识这个选项，会直接启动失败。

## 跨重启与跨重部署（redeploy）保持

让 `<public-port>`（例如 `3485`）在系统重启和日常 `cline-kanban-local-deploy` 之后始终可用，需要同时照顾两层持久化：**`tailscale serve` 规则层**与 **Kanban runtime 启动入口层**。

### 1. 跨 redeploy 保持：`--additional-trusted-browser-origin` 写进 canonical runner

- `tailscale serve` 规则由 `tailscaled` 持久保存（与同机其他端口的 serve 映射如跨实例 `13612` 互不干扰），Kanban 重部署本身不会改动它。
- `--additional-trusted-browser-origin` 刻意不读环境变量，因此必须固化在机器的持久化启动脚本（canonical service runner，如 `~/.local/share/kanban-local-service/run-cline-kanban-3484`）或 LaunchAgent 的 `ProgramArguments` 中。`cline-kanban-local-deploy` 无论是线上 `handover-restart` 还是离线拉起 `serviceLaunch.command`，都会复用这份入口。
- **避免 `while` 循环内存缓存陷阱**：如果 shell supervisor 用 `while :; do ... done` 包裹 runtime，已运行中的 `/bin/sh` 会一直在内存里沿用启动时读入的旧命令行，改完脚本后仅跑 `kanban runtime handover-restart`（`exit 75`）并不会带上新增的 `--additional-trusted-browser-origin`。推荐在 `exit 75` 时通过 `exec "$0" "$@"` 从磁盘重新加载脚本，并对 `PATH` 做幂等拼接：

```sh
#!/bin/sh
set -eu
unset TMUX TMUX_PANE KANBAN_OWNED_COMMAND_EXECUTION_NONCE
service_node=/path/to/node
service_repository=/path/to/cline-kanban
service_entrypoint="$service_repository/dist/cli.js"
trusted_tailscale_origin="https://<machine>.<tailnet>.ts.net:<public-port>"
service_node_dir="$(dirname "$service_node")"
case ":${PATH:-}:" in
    *":$service_node_dir:"*) ;;
    *) export PATH="$service_node_dir:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}" ;;
esac
cd "$service_repository"
exec >>"$HOME/.local/share/kanban-local-service/runtime-3484.log" 2>&1
status=0
"$service_node" "$service_entrypoint" \
    --host 127.0.0.1 \
    --port 3484 \
    --no-open \
    --skip-shutdown-cleanup \
    --additional-trusted-browser-origin "$trusted_tailscale_origin" || status=$?
if [ "$status" -eq 75 ]; then
    sleep 1
    exec "$0" "$@"
fi
exit "$status"
```

- **从旧 `while` 循环 supervisor 首次迁移（不中断托管会话）**：
  1. 先执行 `kanban diagnostics agent-session-pty-hosts --json`，核对 `nonPtyAgentSessionsPreventingContinuity` 与 `pendingHostedSessionSpawnOwnership` 均为空，且所有活跃会话的 `ownership` 均为 `independent_host`（并确认旧 runtime 未设置 `KANBAN_RUNTIME_SHUTDOWN_SIGNAL_DISPOSITION_FOR_HOSTED_AGENT_SESSIONS=terminate`）。
  2. 更新脚本并备份原件。
  3. 向旧 runtime PID 发送 `SIGTERM`（不要用 `kanban runtime stop --terminate-hosted-agent-sessions` 或 `kill -9`）。按 `src/core/runtime-shutdown-trigger.ts` 语义，`SIGTERM` 保留全部独立 PTY host 中的会话，并以非 `75` 码退出，促使旧 `while` 循环 supervisor 一并退出。
  4. 确认旧 runtime 与旧 supervisor 均已退出后，立即在对应 tmux session 启动新版 runner，并再次运行 `kanban diagnostics agent-session-pty-hosts --json` 核对全部托管会话按原 PID 接管完成。

### 2. 跨重启保持：Tailscale 自启 + Kanban 登录自启

只配置 `tailscale serve` 不足以保证重启后立刻可访问：重启后若本机 Kanban runtime 没有自动启动，`tailscale serve` 转发到 `127.0.0.1:<kanban-port>` 会失败。

- **Tailscale 层**：GUI 版 Tailscale 需开启随登录启动；无人值守常驻机使用开源 `tailscaled` LaunchDaemon 时开机即上线，无需登录桌面。`tailscale serve` 规则会自动恢复。
- **Kanban runtime 层（macOS 两种形态）**：
  1. **推荐用于使用 `cline-kanban-local-deploy` + tmux runner 的机器**：注册一个用户级 LaunchAgent（`RunAtLoad=true`、`KeepAlive=false`），调用幂等的 `ensure` 脚本——先检查 `127.0.0.1:<kanban-port>` 是否已在监听，未监听时才清除 `TMUX`/`TMUX_PANE` 并用私有 tmux 启动 canonical runner。
     - 相比早期在 Mac mini 上复用通用 `tmux-resurrect` 快照并另跑独立 `3485` HTTP 反代的旧做法（见 [`tmux-test-isolation-and-private-service-login-restoration.md`](./tmux-test-isolation-and-private-service-login-restoration.md)），这种方式不依赖 `@resurrect-processes ':all:'` 快照回放、避免重放陈旧命令或与私有 socket 冲突，也不再维护会改写 `Origin` 的独立反代进程。
     - 相比 `KeepAlive=true`，它不会在人工 `kanban runtime stop` 或部署切换期间与部署执行器争抢拉起进程。
  2. **适用于纯 LaunchAgent 托管、无 tmux runner 的机器**：由用户级 LaunchAgent 直接在 `ProgramArguments` 中固化 `--additional-trusted-browser-origin` 启动 `node dist/cli.js`（可配 `RunAtLoad=true` + `KeepAlive=true`）。采用此形态时，日常重启/部署流程需与 `launchd` 托管方式保持一致，不要再额外起一套 tmux supervisor。

> 历史说明：早期文档中出现的 `http://<tailnet IP>:3485/cline-kanban` 属于 2026-10 迁移至 `tailscale serve` HTTPS 之前的旧反代形态。新接入或维护既有机器时，统一以本页的 HTTPS + `--additional-trusted-browser-origin` 配方为准。

### 多台机器

每台跑 kanban 的机器各自照做一遍，各用自己的 `<machine>` 名。形态是「每台机器一个浏览器标签页」：两个 runtime 互不相见，同名仓库在两台机器上的 workspace id 相同也没关系。把多台机器合并进一个标签页（联邦）是另一回事，评估见 `.plan/docs/multi-machine-kanban-runtime-federation-evaluation-deferred-until-route-decision.md`。

## 远程设备上的剪贴板

- HTTPS 下，agent TUI 自己的复制（OSC 52）直接写进当前设备的剪贴板。
- agent TUI 开着鼠标追踪时（Claude Code 的 fullscreen 模式、较新的 Codex），普通拖选和右键会被 agent 收走。要用浏览器自己的选区，按住 Shift 拖选（macOS 上是 Option）。
- 终端里的快捷键：
  - macOS：Cmd+C 复制选区。
  - Windows / Linux：Ctrl+Shift+C 复制选区；**Windows 上有选区时 Ctrl+C 也复制**，没有选区时照常发 `^C` 给 agent。
  - 从其他设备访问（非 macOS）时，Ctrl+V 粘贴的是**当前设备**的剪贴板文本。本机访问时 Ctrl+V 仍然发 `^V`，让 agent 读本机剪贴板里的图片。
- 粘贴图片：用输入框的图片粘贴，或把图片拖进终端区域。agent 自己读剪贴板图片时读的是 runtime 所在机器的剪贴板，远程设备上的图片它看不到。

## 远程查看文件：VS Code Remote-SSH

从其他设备访问时，顶栏的「Open」不再在 runtime 所在机器上启动编辑器（那会打开在远端屏幕上，你看不到），而是在当前设备上打开 `vscode://vscode-remote/ssh-remote+<user>@<machine>.<tailnet>.ts.net/<path>` 这样的 Remote-SSH 深链。用户名来自 runtime 广播的主机身份，主机名取当前页面的主机名。支持 VS Code、VS Code Insiders、Cursor、Windsurf，复用 Open 下拉里的同一个偏好；偏好是不支持 Remote-SSH 的目标（Finder、终端等）时，远程访问按 VS Code 处理。

当前设备一次性配置：

1. 安装编辑器和 Remote-SSH 扩展（VS Code 的扩展 id 是 `ms-vscode-remote.remote-ssh`）。
2. 生成 SSH 密钥（`ssh-keygen -t ed25519`），把公钥追加到 runtime 所在机器的 `~/.ssh/authorized_keys`。macOS 需要在「系统设置 → 通用 → 共享」里打开「远程登录」。也可以改用 Tailscale SSH。
3. 自检：`ssh <user>@<machine>.<tailnet>.ts.net` 能免密登录。

每个 Remote-SSH 连接会在 runtime 所在机器上起一个 VS Code Server，常驻约几百 MB，用完关掉窗口即可释放。

## 相关

- [`cli-environment.md`](./cli-environment.md)：CLI 与 runtime 连接相关的环境变量。
- [`architecture.md`](./architecture.md)：runtime 与浏览器的职责划分。
- [`local-redeployment-standard-entry-and-offline-recovery.md`](./local-redeployment-standard-entry-and-offline-recovery.md)：本地标准重部署与 `serviceLaunch` 入口合同。
- [`tmux-test-isolation-and-private-service-login-restoration.md`](./tmux-test-isolation-and-private-service-login-restoration.md)：早期 Mac mini 的 tmux 登录恢复与旧 3485 反代历史记录。
