# 任务在当前部署版本中的提交覆盖

卡片目录行的「部署 N/M」表示：该项目最新成功部署记录的源提交历史，按既有 exact SHA / stable patch-id 一对一判据，包含 M 个已知自有提交中的 N 个。它独立于任务所在列、会话状态和 PDV 核对结果。

- 部分覆盖：例如 `部署 2/5`；全部已知提交覆盖：例如 `部署 5/5`。
- 未匹配到提交：例如 `部署 0/5`；无法可靠核对：`部署 ?`，浮层解释原因。
- 已确认没有已知自有提交时隐藏；尚未启动的 Backlog 卡不展示该指标。
- 分母复用保留提交统计的集合，包含待合入 base 的提交，排除已废弃的 amend/rebase 版本；已删除 worktree 的任务仍读持久来历。
- 新提交可以使 `5/5` 变成 `5/6`；部署回滚到更早源提交后覆盖数可以下降。同一 SHA 重部署仍更新部署身份和时间。

## 数据与刷新

服务端 `task-commit-coverage-in-current-deployment.ts` 读取部署组和任务提交来历，按 `workspaceId` 选当前部署，不使用全局 marker 推断其他项目。读取前复用既有 legacy 状态迁移入口：新文件缺失且旧文件存在时，将 `guided-verification-state.json` 原子迁移为 `post-deploy-verification-state.json`。匹配对照当前源提交可达历史，不能累加历次部署 delta 或用任务在 PDV 组中的存在性代替。

不可变 Git 检查有容量上限的缓存与并发限制；失败不缓存。只有确实需要 patch-id 等价匹配时才扫描从任务来历锚点共同祖先到部署源的区间。缺少部署记录、提交归属、Git 对象或完整历史时输出未知。

`RuntimeTaskWorkspaceMetadata.taskCommitCoverageInCurrentDeployment` 是兼容旧运行时的可选字段。主项目经现有元数据推流传递，跨项目经现有元数据查询传递；两者在 worktree 探针缓存之外更新覆盖。内容版本参与服务端和前端相等比较，核对期间部署变化则重算，避免下发迟到的旧部署结果。

卡片、Focus View、跨项目紧凑行和 PDV 实时卡片副本共用指标组件。悬浮或聚焦显示说明，点按固定浮层；不会转发成卡片导航或拖动。历史快照卡不叠加当前部署投影。

## 解释边界

「全部」仅针对保留的已知提交。匹配到提交历史不保证其功能效果仍存在，例如后续 revert 仍保留原提交的祖先身份；功能效果由部署后验证另行判断。无法由单提交 patch-id 证明的 squash 映射不会被推断为已部署。

## Agent 查卡与跨设备核对

`kanban task deployment-status --task-id abc12` 查询本机当前登记的部署，附部署 ID、完整 SHA、时间和未匹配提交。`--target-instance` 接受设备名或持久 ID。来源卡仍按 get 的规则解析。比如从 A 查 B 的卡在 C 的覆盖，用 `kanban task deployment-status --instance B --project cline-kanban --task-id abc12 --target-instance C`。

get 和 get-current-task 的 task、lookup 普通及热索引最终可见的 cards 均附 deployment，补查限两秒。list 加 --include-deployment 或 --target-instance 后按筛选结果去重，每批最多 100 张。查卡超时或旧运行时缺能力时，原查询结果保留，部署字段降为 unknown。检索缺口 coverageGaps 只反映检索材料。网页继续展示所属实例的覆盖。

status 的 all、partial、none 分别对应全部、部分、零匹配。no_commits 表示已知没有自有提交。unknown 带 unavailableReason，可用专项命令复核。命令成功仅表示查询完成。

发起端通过配对只读授权分别查来源和目标，按网络 origin 识别唯一同源目标项目。目标只提供当前登记版本，来源核对本地提交历史，无需向目标发送任务内容。来源缺目标版本或历史不完整时返回未知，不触发 fetch。跨机双方需支持新协议，离线目录和同名项目均不能替代同源证据。

活跃任务共用任务列表的工作树观测，可在没有网页订阅时刷新提交归属。工作树已删除时只核对保留的历史。新建工作树的来历记录使用卡片创建时间绑定身份，避免跨设备时钟偏差。旧记录不批量迁移。若创建身份不符、旧来历早于当前卡片、基准不一致或检查期间发生变动且重试未能确认，返回未知。
