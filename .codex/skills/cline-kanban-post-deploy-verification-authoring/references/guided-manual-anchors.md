# PDV 分析正面清单与 Guided Manual Anchor 参考

## 部署后待验正面清单（命中即保留）

- **真实 UI 交互与视觉层级**：z-index、面板挂载/门控、真实浏览器与真实 `dist` 渲染。
- **跨进程 / 跨重启持久化**：写盘文件、迁移、文件锁。
- **真实 PTY / agent 会话集成**：终端 agent 启动、hook 收集、输出反应。
- **server ↔ web 实时链路**：tRPC / WebSocket / 轮询对账。
- **CLI ↔ live server**：CLI 命令经 tRPC 打到真实运行实例。
- **dist 构建差异**：打包后行为 ≠ dev（构建期宏、环境注入、静态资源拷贝）。
- **性能 / 时序**：节流、防抖、超时、重绘。

**排除法**（命中即划掉）：已被自动化测试或 worktree dev server 现场测试充分覆盖、且部署不改变结论的行为。

## 选型背景与多模态判定要求

- **非 UI 断言优先 `automated_script`**：长期方向是非 UI 断言全自动监测、UI 断言由「自然使用中程序化捕捉 + 多模态 agent 判定」完成，人工观测仅兜底（见 `docs/post-deploy-verification-natural-usage-observation-pipeline-design.md`）。仅在确需人眼/人手或脚本化成本过高时选 `guided_manual`。
- `guided_manual` 的 `expectedObservation` / `failureSignature` 必须写成**看一眼截图或 DOM 就能判定**的具体描述（元素、位置、状态），`anchor` 必须指向稳定 `data-verification-anchor`。
- 不为凑数注册：用户可对未勾项逐项带原因结案，低价值项只会变成原因记录。

## `data-verification-anchor` 键表

源码构造器见 `web-ui/src/components/post-deploy-verification/verification-anchor-registry.ts`：

| 键 / 构造模式 | 目标元素 | 说明 |
| --- | --- | --- |
| `cross-project-task-switcher-section-row:<workspaceId>:<taskId>` | 统一任务视图中任务的主行 | `crossProjectTaskSwitcherSectionRowAnchorKey`；Pinned 副本行不带 |
| `cross-project-task-switcher-section:<分区 ID 下划线换连字符>` | 统一任务视图的分区容器 | `viewingSystemSectionAnchorKey`；Stage 分组的分区 ID 即列 ID |
| `viewing-system-view-controls` | View 控件区 | 统一视图控件 |
| `viewing-system-project-device-filter` | 项目与设备筛选区 | 统一视图筛选 |
| `task-detail:<taskId>` | Focus/Detail 视图任务详情容器 | 需配合 `anchor.view: "task_detail"` |
| `verification-panel-task:<taskId>` | 验证面板内任务卡 | 无专属 anchor 时的降级目标 |

- **`anchor.view`**：`board`（导航回统一视图）或 `task_detail`（打开任务详情）。指向新 UI 元素时，须在同一 PR 给目标元素挂上对应的 `data-verification-anchor`。
- **已退役旧键（新验证禁止使用）**：单项目看板已退役（见 `docs/viewing-system-scope-grouping-and-activity-window.md`），旧键 `board-column:<id>`、`board-task-card:<taskId>`、`same-repository-merged-board-view-controls` 仅通过 `resolveRetiredVerificationAnchorKeySuccessors` 为历史已注册项保留承接。
