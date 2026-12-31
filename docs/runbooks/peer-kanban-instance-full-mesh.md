# 新设备接入与全互联验收

本流程适用于已明确成员和授权范围的 Kanban 实例。A → B 表示 A 主动访问 B，授权由 B 签发。三台设备全互联需要三对配对、六次独立的出站验证。向已有 N 台设备加入一台时，新增 N 对，验收时也复查原有连接。

## 先核对成员和路径

1. 在各台机器上执行下列只读查询。按持久实例 ID 认设备，核对显示名、实际监听、已绑定且未撤销的授权、对端保存的授权 ID、端点顺序、选择模式和 TLS 指纹。仅在本地核对，勿把配对码、令牌或私有网络清单写入仓库。

   ```sh
   kanban instance show
   kanban instance peer status
   kanban instance grant list
   ```

2. 为每个方向记录来访方、所属方、从来访方可达的入口 URL 和目标档位。成员以用户指定范围为准。新成员的权限单独确认，最高档 `act_as_user` 覆盖整台实例，能操作任务终端和答复工具权限请求。接收新任务、允许认领迁出和接收文件等全局开关影响所有来访方，未经明确要求保留原值。
3. 区分 SSH 管理路径和 Kanban 业务路径。自动双向操作要求执行端能用非交互 SSH 在目标机运行 CLI。先在目标机用 `kanban instance show` 核对身份。`--peer-ssh` 仅接受 SSH 目标，不接受 `-F` 等选项，使用快捷命令前要确认普通 SSH 能解析同一目标。
4. 确认目标入口实际监听。回环地址只在各自机器内有效。使用隧道时查本机监听进程、转发目标和对端实际入口。使用直连时核对目标地址。确认任意一对的路径不经第三台成员转发，另记共用中转服务等外部依赖。

## 逐对处理差异

先对已有配对做下节的逐向检查。符合目标的设备对直接跳过。已有连接仅网络故障时先恢复路径，避免重配覆盖备用端点。只开单向访问或两方向档位不同时，按[配对说明](../peer-kanban-instance-access-and-unified-board.md#操作)分别在签发端授权，跳过双向命令。

在 A 执行以下预览。先设好 B 的 SSH 目标 `B_SSH`、B 的持久 ID `B_ID`、批准的双向档位 `LEVEL` 以及两个入口地址 `A_URL_FROM_B`、`B_URL_FROM_A`。注意 `--local-ingress-url` 填 **B 访问 A** 使用的地址，`--peer-ingress-url` 填 **A 访问 B** 使用的地址。回环或通配监听无法自动推导这些地址。

```sh
# 初次配对、缺一方向或原授权已撤销
kanban instance grant pair-bidirectional --peer-ssh "$B_SSH" \
  --local-ingress-url "$A_URL_FROM_B" --peer-ingress-url "$B_URL_FROM_A" \
  --permission "$LEVEL" --dry-run

# 双向配对完整，仅档位需要调整
kanban instance grant set-bidirectional-permission --instance "$B_ID" \
  --peer-ssh "$B_SSH" --permission "$LEVEL" --dry-run
```

按实际情况选一条。使用 `pair-bidirectional` 时，把预览里的 `plan.peerInstance.persistentKanbanInstanceId` 与 `B_ID` 比对，若不一致就停止。补齐缺失方向也可能改变已有方向的权限。核对两端身份、入口和各自的档位变化后，仅对获准差异移除 `--dry-run` 执行。

执行中断或只完成一侧时，重新读取两端记录，确认新签授权是否已撤销、哪一方向仍待处理。保留已成功的方向，核对原有备用端点、策略和指纹是否仍在。

## 逐向验收

在每台来访设备上，为每个其他成员分别运行下列命令，`TARGET_ID` 使用目标实例的持久 ID。使用对应设备自己的 CLI。只读检查无需实际建卡、迁移或输入终端命令。

```sh
kanban instance peer check --instance "$TARGET_ID"
```

逐行记录结果，例如 A → B、B → A、A → C、C → A、B → C、C → B。命令返回 `ok: true` 时仍需检查握手结果。每行同时满足以下条件才算通过。

- `check.reachable` 为真，`check.compatibility` 为 `compatible`。
- `check.handshake.owningPersistentKanbanInstanceId` 与目标 ID 一致，`check.handshake.grantId` 与 `peer.grantId` 一致，`check.handshake.grantedPermissionLevel` 等于目标档位。
- 实际访问的端点和传输保护符合预期。需要建卡、认领或传文件时，再核实所属端握手通告的对应开关。

单侧 `grant status` 能看到本机签发的记录，无法证明对方仍保存配对或能反向访问。某方向缺证时标为未验证。隧道不通先检查转发，证书不符先向所属端核实指纹，协议不兼容先对齐版本。修复后从两端重新检查，重复验收只做读取和握手。
