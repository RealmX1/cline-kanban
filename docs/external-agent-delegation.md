# 按次委派与远程 Claude 协作

原卡的 Sessions 提供委派和远程会话。只需要报告时用委派，独立上下文会读取发起时的候选。持续问答用 By the way。共同改原任务工作树用 Peer。执行设备不需要登记原项目，三个入口都不新建 Task，不转移执行所有权。

## 实例配置

先完成[实例配对](peer-kanban-instance-access-and-unified-board.md)。请在各自设备独立终端中配置。WSA 需已登录 Claude，使用支持受限工具的 CLI，授予发起方至少 operate。接收委派开关独立于接收新任务，默认关闭。

```sh
# 接收设备
kanban instance settings --accepts-delegations true
# 发起设备
kanban delegate devices
kanban delegate discover --execution-instance ws-a --agent claude
kanban delegate default --execution-instance ws-a
# 仅在允许对方写入实时工作树时授予
kanban delegate trust --execution-instance ws-a
kanban delegate revoke --execution-instance ws-a
```

默认设备按发起端保存稳定 ID。候选只选 ws-a 时将其设为默认即可。显式设备优先，local 强制本机。未配置时在本机执行，已选目标不可用时返回错误。默认目标和写信任需要在本机终端输入设备 ID 确认。断线时暂停操作，按原目标与原生会话身份显式续接。已登记但无结果的命令或写入先在原机核查，不能假定失败并自动重放。

## CLI 契约 v1

```json
{
  "version": 1,
  "key": "example-unique-review-1",
  "agent": "claude",
  "executionInstance": "ws-a",
  "cwd": "/absolute/path/to/worktree",
  "prompt": "请审查变更，报告位置、影响和复现依据。",
  "access": "read",
  "materials": ["docs/architecture.md"]
}
```

```sh
kanban delegate preview --file request.json
kanban delegate run --file request.json
# 看板主会话内用 dispatch 托管，结果自动回到原卡，不需再次 park
kanban delegate dispatch --file request.json
kanban delegate get --id "$id"
kanban delegate result --id "$id"
kanban delegate cancel --id "$id"
kanban delegate resume --id "$id" --prompt "请核对一个细节"
```

- run 前台返回完整记录，无需运行看板。dispatch 以原卡、代次、工作树及创建者隔离幂等键，使用返回的 id 查询。两者择一。同键重试取回已有记录，重新审查变化后的代码须换键。可选 model 取自 discover。结果包含 status、history，以及宿主返回的 report、model、nativeId 或 error。
- 本机可选 claude、agy、codex、kimi。read 为默认。isolated-write 在独立快照上执行，patchFile 给出补丁位置，不自动应用。macOS 使用系统沙箱加强原工作树写保护。托管委派限当前主会话。原卡材料须写工作树相对路径。
- 独立材料目录或 Git 工作树根目录可用作 cwd。快照包含已跟踪内容和未被忽略的新文件，跳过链接和常见敏感路径。单文件上限 32 MiB，候选总计 512 MiB，附加文本材料合计 1 MiB。显式材料和工具返回的文件内容会交给所选模型，发起前应检查敏感内容。记录与原始回执保留在发起设备的 external-delegation 状态目录。
- 跨机仅支持 Claude。接收端只启用 owner MCP。By the way 查询实时文件，Peer 还可写，命令需要在原机逐项核准。只读权限或 Plan 会限制为只读。工具支持 read、list、search、diff，写入已有目录用 write，执行受审批命令用 command。远端只拿到工具结果，命令在原设备工作树使用精简环境运行。
- 远程侧会话用 task conversation-session create，加 --execution-instance ws-a、--agent claude、--role by_the_way 或 task_collaborator、--context-source fresh 及显式 --start-in-plan-mode。支持提取上下文，不支持跨机原生 fork。用 task conversation-session external --task-id 指定宿主卡，附 --session-id 和 --message、--stop 或 --report。记录独立显示于原卡 Sessions，使用结构化消息，无远程原生 TUI。

## 中断与快照保留

无 taskId 的前台只读委派由独立执行进程接手冻结回合，前台等待其完成。观察端超时或断开后用 `kanban delegate get --id "$id"` 核对原回合，仍在运行就继续等待，已交付直接取原报告。需要停止请显式使用 `kanban delegate cancel --id "$id"`。若执行进程本身失联，`executionUnconfirmed` 表示宿主终态缺证，不能据此补派、续接或释放。托管执行和侧会话仍使用原有归属及撤销检查。

确认预检未进入执行时回执带 `notStarted`。若回执带 `awaitingWorker`，回合已经冻结但尚未接手。用原始请求文件同键运行 `delegate run` 可继续交接，执行端会在锁内核对回合号，不能换键重派。仅在执行进程已退出且原回合仍未接手时记录交接失败。

本机 Antigravity 只读委派只允许文件与检索工具。使用随请求附带的补丁，不要求执行 Git、Shell 或测试。发生权限拒绝时保留已确认的原生会话 ID 和失败记录，不采信半段报告。

按次委派的每个托管回合独立登记。重启时先按原授权和执行 ID 查询已完成的远端报告。结果未知时交回核对，不自动重放。长文本续接可使用 `kanban delegate resume --id "$id" --prompt-file followup.md`。终态记录默认保留候选以便续接，确定无需再续接时可用 `kanban delegate release --id "$id"` 释放候选副本，保留报告和补丁。审批命令请在发起设备的 Sessions 逐条核对。
