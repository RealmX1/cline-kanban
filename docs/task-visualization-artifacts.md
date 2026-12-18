# 任务 HTML 可视化发布与远端预览

## 已批准的实现合同

- 能力：任务生成的 HTML 及声明资源由 Kanban 持久托管，通过当前浏览器的访问入口查看。
- 用户选择：通用 HTML、看板内自动预览、Kanban 与 `visualization-platform` 协同、只在最近操作且仍在前台查看该任务的页面自动展示。
- 边界：保留本地文件；不新增独立托管进程，不实现 Electron、跨设备离线同步或应用后端。本轮交付为实现与验证，提交、合并和部署依后续授权执行。
- 验收：资源可加载、脚本与看板隔离、归属包含 workspaceId、重启与源目录清理后仍可查看、重试不重复发布、多设备只选定一个自动预览页面。
- 切片：先验证持久发布与内容路由，再验证浏览器路由与桌面/手机预览，最后验证 skill 自动发布与原有文件协议兼容。

## 发布契约

发布先固化持久包，运行时接受后才更新任务清单。CLI 固化发布包并保留明确拒绝的证据，清单、版本与预览请求由运行时维护。
HTML 入口相对于声明的源根目录定位；额外资源通过显式的「包内相对路径 = 本机文件或目录」映射打包。
映射根可显式指向软链目录，但内部软链不能逃出该映射的真实根。不会提供任意本机路径的 HTTP 读取接口。

产物归属为 workspaceId + taskId，源 HTML 的稳定标识决定产物身份，内容摘要决定不可变版本。
首次有效发布请求自动预览；后续更新保留阅读中的版本，由用户刷新。显式 request-preview 可再次请求展示。
同一任务的固化包在跨进程文件锁内分配并持久保存递增序号，运行时据此拒绝迟到旧包，
同毫秒与进程重启均不会改变顺序。旧 schema 缺少序号时回退到固化时间；同毫秒不同内容无法证明较新，保留当前版本。
`--request-preview` 对未变化内容也生效；同一发布请求重试只登记一次预览。

## 浏览器与内容隔离

查看器沿用当前看板 origin，内容位于带单产物只读凭据的路由。HTML 由 CSP 与 iframe 双重 sandbox 隔离，允许脚本而不授予同源身份。
只读内容路由单独处理 opaque origin 的资源读取；tRPC 和终端 WebSocket 的 Host、Origin 与认证门禁继续生效。
共享链接指向查看器，查看器通过当前认证换取有限时效的内容凭据，不把宿主路径或内部认证令牌写进链接。

面板在前台可见且清单成功加载后，没有有效选择时默认展示最近发布的产物；按 `publishedAtMs` 降序、
产物 ID 升序确定。空清单收到首次发布也会自动展示。已有有效选择保留当前修订及 iframe，普通更新只提示新版本。
独立和展开查看器优先遵循链接指定的产物及修订，无效链接明确报错，不自动替换内容。
隐藏面板不因清单刷新开始加载；自动预览等待授予或失败清空后也不走默认选图绕过门禁。
失败后刷新、重连或恢复可见均不重新挂载，用户重试或新的有效预览授予才能继续。

## 跨实例只读查看与历史版本

本机和远端共用版本选择器。`list` 列出每个产物的最新版，`listRevisions` 按选中产物读取已固化的修订，核对项目、任务、产物与修订的归属。相同内容只保留一个修订。再次发布同一内容时，当前版本号和标题以登记表为准，历史列表不还原每一次发布事件。重试、展开与在新标签打开均保留正在查看的修订。

远端面板、展开视图和独立页使用带实例限定的项目 ID。所属实例只接收裸项目 ID，允许 `read` 档调用上述查询和 `preparePreview`。远端清单省略所属设备的浏览器投递状态，来访页面不参与自动预览投递。任务认领迁移流程保持原样。

- 所属实例签发绑定当前授权的专用读取凭据。签名与普通内容地址的签名分开，不能在另一入口重放。来访实例将凭据留在有界内存映射中，重新生成查看链接和临时内容地址。查看链接可在该实例刷新或重开，内容地址至多有效 24 小时，运行时重启或映射被回收后需要重新准备。
- 每个 HTML 和关联资源的 GET/HEAD 通过来访实例的 Host 门禁，再经当前配对端点向所属设备固定入口请求。所属设备核对授权、协议、项目、修订和资源清单，校验摘要并在发送前复核授权。撤权会中止活动传输。两端都不持久缓存代理内容。
- 来访实例按已验证的浏览器入口和本次临时地址限制 CSP 的网络资源范围，保留 iframe 与 CSP 双重 sandbox。仅在成功返回的入口注入加载证明，使用限定项目 ID 和本次随机确认值。资源应使用包内相对路径，外部脚本、样式、图片、数据接口会被阻止。
- 可见远端面板每 10 秒复核，页面隐藏时暂停读取。关联资源加载失败时提示内容可能不完整，保留已经展示的页面。确认断连或暂时故障重试耗尽后卸载，恢复后重新读取原修订。授权或协议错误需要处理后重试。独立查看页使用同一套检查。只有成功读取空清单才显示空态。

## 恢复与验证

浏览器清单每次读取限时 8 秒，暂时失败后按 400 毫秒、1200 毫秒间隔最多重试两次。
清单与其他 tRPC 查询合批时，取消单条查询不一定取消整批 HTTP 请求；清单在取消时独立结束读取，
不接受超时后的迟到结果，也不取消同批其他查询。权限或身份错误不自动重试。
网络恢复、页面重新可见、运行时重连或手动重试均可补读；刷新失败保留已有任务名、选择及 iframe 阅读位置。
只有成功取得空清单才显示空态；读取失败显示错误与重试入口。

待接受包跨重启保存。暂时故障有界退避，记录具体失败和下一次恢复条件；永久损坏保留失败证据，不覆盖已发布版本。
网络中断、内部错误或结果未知时，CLI 返回 `ok=true / awaiting_runtime_acceptance`，保留持久包供恢复。
任务不存在、Done 只读或归属错误被明确拒绝时，CLI 非零退出并返回 `ok=false / runtime_acceptance_rejected`；原包与首次拒绝记录保留，重启扫描不再尝试接受。修正原因后重新 publish 会创建新请求。
运行时重启重建浏览器上下文；展示请求按 ID 与浏览器回执去重。离线期间的产物通过清单恢复，不批量重放自动打开。
自动投递先由页面接受，再由服务端授予绑定请求、页面和投递 ID 的唯一接受权，获得授予后才挂载 iframe。
5 秒只限制尚未接受的 offer；已接受的慢加载不能直接改派。成功入口响应注入绑定本次内容凭据和修订的加载证明，
查看器同时核对当前 frame、opaque origin、完整产物归属和随机证明；iframe load、HTTP 错误文档或旧 frame 消息不算展示成功。
内容 30 秒未确认即卸载 frame，卸载后才释放接受权；服务端 45 秒仍未完成则请求取消，10 秒未确认取消即持久记录失败并停止自动改派。
失败、拒绝只向未尝试页面改派，最多 3 次；接受后断线或重启保留失败原因并停止自动复制打开，用户可从产物清单手动重试。
旧版浏览器未声明接受协议时不接收自动预览；更新页面后即可使用。关闭或主动切走预览记录独立的 dismissed 回执，
不把取消写成展示成功，也不在后续心跳时重新抢回面板。
测试使用隔离 HOME、临时发布源和临时运行时，不向真实任务或关系账本造测试数据。

## 使用方式

```sh
kanban task visualization publish --task-id <任务ID> --project-path <主仓库> \
  --source-html-file <HTML绝对路径> --title "架构说明" \
  --resource-mapping "assets=<资源目录绝对路径>"
kanban task visualization list --task-id <任务ID> --project-path <主仓库>
kanban task visualization request-preview --task-id <任务ID> --project-path <主仓库> \
  --visualization-artifact-id <list返回的ID>
```

入口默认按文件名放入包内；需要保留 `sessions/<文件名>.html` 等层级时，声明 `--source-root-directory`。

`publish` 从已注册项目的任务记录自动解析任务名，在本地 HTML 与持久包中写入任务 ID、任务名。
可视化标题仍由 `--title` 指定，不会被任务名替代。单独生成本地页面时可使用
`kanban task visualization apply-task-attribution-to-html --task-id <任务ID> --project-path <主仓库> --source-html-file <HTML绝对路径>`，
该命令幂等更新唯一署名区，不请求预览，成功回执含 `taskAttribution` 与 `didUpdateHtml`。
署名固定显示在页面右下方，不参与原页面的 grid/flex 排版，指针事件穿透到原页面。
HTML 入口的单文件 50MiB 限额包含署名，按最终 UTF-8 字节数在本地写入前检查；超限则保留原文件并明确失败，
不会先写大文件再卡在打包或重试。离线固化的包如在运行时补署名后超限，以 `BAD_REQUEST` 明确拒绝并保留包证据。
任务改名后，查看器读取当前任务名，本地文件在下次生成或发布时更新。
旧托管产物无需重新发布即可在查看器显示署名，历史修订摘要不被改写。
本地任务名暂不可读时保留发布源，`localTaskAttributionStatus=pending` 明确表示本地尚未完整署名；
服务端独立校验身份并在受理时补齐持久包，暂时失败沿用现有等待恢复流程。
`--no-preview` 只发布，`--request-preview` 则在更新版本时也请求预览。普通更新只提示加载新版本。
只读清单返回 `visualizationPublicationProtocolVersion=task-visualization-artifacts/v1`；skill 的 `--help` 声明同一协议，便于部署后检查两仓安装状态。

## 自动化验证

运行时经 `npm run test:guarded -- --project precommit-safe test/runtime/task-visualization-artifacts` 验证。
真实打包态浏览器用例位于 `test/integration/task-visualization-artifacts-real-browser.integration.test.ts`，通过
`KANBAN_TASK_VISUALIZATION_PACKAGED_CLI_PATH` 指定隔离构建的 CLI；`PLAYWRIGHT_BROWSERS_PATH` 指定现有浏览器缓存。
额外设置 `KANBAN_TASK_VISUALIZATION_PLATFORM_SCRIPT_PATH` 可联合验证另一个仓库中的 skill；截图目录用
`KANBAN_TASK_VISUALIZATION_BROWSER_EVIDENCE_DIRECTORY` 指向持久位置。
只检查署名对 grid/flex 布局与交互的影响时，可设置 `KANBAN_RUN_HTML_TASK_ATTRIBUTION_LAYOUT_BROWSER_CHECK=1` 与
`PLAYWRIGHT_BROWSERS_PATH`，经 guarded `runtime-integration` 入口运行
`test/integration/task-visualization-html-task-attribution-layout-real-browser.integration.test.ts`，不启动运行时。
