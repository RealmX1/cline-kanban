---
name: cline-kanban-post-deploy-verification-authoring
description: 在 Cline Kanban 任务实现收尾时分析并注册部署后验证，区分自动脚本与引导人工项，让真实运行实例上的待验断言进入验证面板。仅编写和注册定义，不执行验证、不勾选、不部署、不移列。
---

# Cline Kanban Post-Deploy Verification Authoring

## Core Rule & Boundary

在任务实现收尾 / 宣告完成 / 进 review 前，筛选出**仅在部署后真实运行实例才验得到**的断言，注册为 `automated_script` 或 `guided_manual`（写 definition JSON → `kanban verification register`）。

- **只分析与注册**：不运行验证、不勾选、不部署、不移列；勿在运行/勾选/部署场景调用。
- **幂等 reconcile**：修复改变可观察行为时重入，按 `verificationId` 只 diff 并 upsert，不重复堆叠。
- 用用户偏好语言（本项目中文）汇报。

## 前置（Failure Gate）

1. 取 `taskId`（优先 `KANBAN_HOOK_TASK_ID`）与 workspace（`KANBAN_HOOK_WORKSPACE_ID` / `--project-path`）；缺失且用户未给 → **停**并询问。
2. 确认 `kanban verification --help` 可用（含 `register`/`list`/`unregister`/`cleanup`）。

## Step 1–2：分析与选型

产出「行为 × 部署前已证 × 部署后待验 × 类型」表，划掉已被自动化测试或 worktree dev server 充分证明的项（正面清单与排除法见 [references/guided-manual-anchors.md](references/guided-manual-anchors.md)）。若无部署后独有断言，如实说明无需注册，**绝不凑数**。

- **`automated_script`**（非 UI 优先）：可经 CLI/HTTP/只读状态文件程序化观察、无需人眼/人手、幂等可重跑、副作用可回收。
- **`guided_manual`**：确需人眼/人手/真浏览器或脚本化成本过高时选；`expectedObservation` / `failureSignature` 须看一眼截图或 DOM 即可判定。

## Step 3：编写 `automated_script`

- **资产目录**：脚本与 fixture 必须落进 `register` 返回的 `assetsDir`（`~/.cline/kanban/verifications/<verificationId>/`），**禁指向 task worktree**。
- **入口与退出码**：`script.entrypoint` 在 `assetsDir` 内，`interpreter` 为 `bash`/`node`，`timeoutMs` 默认 60000，运行时 `cwd = assetsDir`。`0 = 通过`，非 0 = 失败（无 skip 态；前置不可用须非 0 退出并说明，禁静默 exit 0）。
- **隔离**：经 `KANBAN_RUNTIME_HOST`/`KANBAN_RUNTIME_PORT` 与只读 CLI/状态文件观察（注入 `KANBAN_VERIFICATION_ID`）；临时实体带 `[vrf:<verificationId>]` 且 `finally` 无条件删除；**禁触碰** runtime config、用户数据或其他任务状态。骨架见 [references/automatic-script-skeleton.md](references/automatic-script-skeleton.md)。

## Step 4：编写 `guided_manual`

- `label` 写可勾选观察断言（非动作）；`guidance.steps` 现场指导且首步定位视图；`expectedObservation` 与 `failureSignature` 分述。
- `guidance.anchor` 用稳定 `data-verification-anchor` 键与 `anchor.view`（`board`|`task_detail`），禁用已退役单项目看板旧键；键表见 [references/guided-manual-anchors.md](references/guided-manual-anchors.md)，示例见 [references/definition-examples.md](references/definition-examples.md)。

## Step 5–6：注册、Dry-Run 与清理

1. 写 definition JSON 临时文件并运行 `kanban verification register --task-id <id> [--project-path <p>] --definition-file <path.json>`，落盘脚本至 `assetsDir`。
2. **automated 必做 dry-run**：在旧运行实例上手动跑脚本；**允许 fail**，**禁 crash / 超时 / 留残留**。
3. 用 `kanban verification list --task-id <id>` 自查；多轮修复复用同 `verificationId`。
4. **`cleanup`**：`automatic` 仅限资产全在 `assetsDir` 且无 repo 改动；`manual` 保留资产并在 `manualSteps` 写清清理命令；`retain` 为刻意保留（不删不提示）。**含 repo 插桩强制 `manual`（Failure Gate）**，插桩加 `// KANBAN-VERIFICATION-SCOPED:<verificationId>`（多行 `-BEGIN`/`-END`）。自然使用观察结案会保留资产不注销，脚本须长期可重跑（见 `docs/post-deploy-verification.md`）。

## Step 7：声明部署影响（跨设备同步）

部署后验证之外，收尾时还要为本任务的提交声明**部署影响**，供各设备跟进 deploy-ready 时决定能否自动部署、能否分批越过（类别定义见 `docs/cross-device-git-sync.md`）。

1. 预填：`kanban cross-device-sync classify --repo <主仓> --from <task base> --to <task tip>`，得到程序化类别与证据。
2. 确认后写入：`kanban cross-device-sync declare-impact --repo <主仓> --commits <task base>..<task tip> --category <c> [--category …] [--reason …] [--task-id <id>]`。
   - 类别取值：none、restart-only、dependencies、session-continuity、state-migration、peer-protocol、other。
   - 只能补充更严格的类别，不能删掉分类器判出的类别。
   - 不属于任何一类的影响用 `other`，并用 `--other-description` 写清楚影响。
3. 仓库未配置协调远端时，声明只写入本机 notes（输出里 `sync.outcome=not_configured`），属正常情况。
4. notes 挂在提交 SHA 上：最后一次吸收 base（rebase）之后、handback 之前声明或复核；`setup` 已配 `notes.rewriteRef` 让 rebase/amend 带走 notes，cherry-pick/squash 不会，改写后须重新声明。

## Failure Gates & Output Expectations

命中即停：缺 `taskId`；automated `script` 为空或指向 worktree；dry-run crash/超时/留残留；含 repo 插桩标 `automatic`；造假验证凑数。

汇报必含：① 分析表；② 注册清单（`verificationId`/`kind`/`label`/`assetsDir`/`cleanup.mode`）；③ automated dry-run 结论；④ `verification list` 摘要；⑤ 预计挂载条数；⑥ 兜底清理文本（`kanban verification cleanup --verification-id <id>` + 插桩扫描命令）；⑦ 部署影响声明（类别、与分类器的差异、notes 同步结果）。
