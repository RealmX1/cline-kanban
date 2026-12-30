# 看板网络消耗与增长归因

运行时默认每分钟写入一条本地 network-usage-window 诊断记录。按 UTC 日分段，沿用高频日志的 14 天保留目标、64 MiB 软限与 256 MiB 硬限。硬限可能提前淘汰历史。查询可离线使用，不向对端发送请求。

```sh
kanban diagnostics network-usage
kanban diagnostics network-usage --since 24h --compare
kanban diagnostics network-usage --since 7d --group-by source --json
kanban diagnostics network-usage --group-by route
kanban diagnostics network-usage --group-by peer
kanban diagnostics network-usage --group-by task
```

默认按 feature 展示近 24 小时各层前 15 项，JSON 保留全部分组。先用 source 区分 runtime、agent（含任务工具）、shell（用户终端）、child 与 git，再用 route 和 peer 检查通道，最后用 feature 查功能变化。task 按工作区和卡号区分，只有已知归属的进程能回填。未归属不均摊。只保留聚合字节、次数、分类和归属键，不写正文、地址、URL、请求头或命令行。

## 三种读数各自使用

- transport 是 macOS nettop 每 5 秒的双向增量，丢弃启动存量。外联估算包含非回环接口、VPN、匹配到的配对隧道、对端入口与系统本机代理，排除普通回环和未知接口。不再叠加转发进程、浏览器或 VPN 外层。局域网可能被计入，未识别的回环反代（包括 Tailscale Serve 代理到主页面入口）可能漏算。仅用数字地址和端口匹配配对端点，不解析域名。来访归 incoming，共用端点归 shared。代理使用系统配置，应用私设代理可能落入回环。此估算不直接对应运营商账单。
- socket 是两个服务入口及 Node HTTP 客户端（含 undici）按连接结算的 Node 字节计数，含 HTTP 头与 WS 帧。升级前后分开结算，TLS 只观察解密后的连接。可用来交叉核对系统采样。WS 升级按成功接入计数。
- application 的 WS 按提交或接收的消息大小统计，终端上游转发按帧数据块统计，HTTP 按编码后的正文和完整请求的已知 Content-Length 统计。压缩收益只比较同一响应在压缩中间件两侧的字节。批量 tRPC 单列，配额和未知接口不细分。peer.http 统计出站调用和失败次数，peer.http.retry 记录转发重试，model.http 通过常见模型请求路径识别调用。peer.reconnect 记录对端重连尝试。状态首帧与增量分列，首帧可能源于切项目、打开页面或重连。不要把三个层次相加。

## 趋势与限制

速率以观测窗口的墙钟并集为分母，MB 和 GB 采用十进制。跨界窗口按时长比例分摊，最大值保留整个窗口的观察值。P95 与峰值基于单个运行实例的窗口均速。无页面 WS 只代表没有观察到 UI 长连接，后台任务仍可联网。预测按当前均速外推。--compare 对照紧邻的等长时段，同时列出昨天同一时间结束的最多 24 小时均速。趋势按 UTC 小时或日分桶。

系统采样只跟踪运行时及常见工具名中能归属的进程，复用约 15 秒的进程树快照。短命 Git、未识别的工具、缓冲延迟及重启都可能造成低估。样本数与解析耗时仅反映系统数据读取，不含外部工具 CPU。降级窗口包含缺样或样本不足预期八成的窗口。有系统样本表示该窗口至少收到一次增量。未支持系统或采样失败时仍提供连接和应用读数，系统速率不可用。日志丢失和缺样不能推断为零消耗。每分钟保留 256 个细分组，超限后按层与网络路径汇总，保留字节并报告超限次数。系统层排行仅包含外联。短于 5 秒的关停尾窗保留总量，但不参与峰值、P95 和最新速率，休眠长窗只取靠近末端的采样时长，最少按一分钟估算。

部署后先观察完整 24 小时，再用七天对比检查同等活跃程度下的变化。结合首帧、重连、任务进程和无页面期间的读数判断增长来源。
