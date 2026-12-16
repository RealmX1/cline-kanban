# 跨设备 git 同步：公开 origin 发布 main，私有伴生仓承载协调数据

> 实现：`src/cross-device-sync/`、`src/commands/cross-device-sync.ts`；skill 侧（Tier 1 落地先发布、task 分支改推私有仓）在 base-branch-sync skill 中实现。

## 为什么

合入方式是 base branch sync，它只合进**本设备**的 local main。多台设备之间要靠手动 push/fetch 才能拿到彼此的提交，main 因此长期不一致。不改走 PR 工作流；改成三条分开的线：

| 线 | 在哪里 | 何时推进 | 用途 |
| --- | --- | --- | --- |
| 集成线 `main` | 公开 origin | handback 落地时先条件推送，成功后才算落地 | 新 task 的默认基线 |
| 绿水位 | 私有伴生仓 `refs/kanban-coordination/<base>/green/<platform>` | 测试列车在该平台判绿 | 跨设备可见的验证状态 |
| deploy-ready | 私有伴生仓 `refs/kanban-coordination/<base>/deploy-ready` | 各平台绿水位的共同祖先前进 | 各设备跟进部署的信号（与 prod 无关） |

这一思路与 Cursor 2026 年初的长程多 agent 实验一致：大家直接写同一个共享分支，接受一个小而稳定的错误率，另外维护一个「绿」分支兜底。

## 两个远端的分工

原则：**每类数据只有一个权威远端**。origin 是公开 fork：GitHub 不能按分支限制读取，公开 fork 也不能单独改成私有，所以内部数据放进另建的私有仓（不是 fork）。

| 数据 | 权威远端 |
| --- | --- |
| `main` | 公开 origin |
| 绿水位、deploy-ready、红灯认领（`refs/kanban-coordination/*`） | 私有伴生仓 |
| 部署影响声明 `refs/notes/kanban/deploy-impact`、判绿证明 `refs/notes/kanban/green-attestations` | 私有伴生仓 |
| 失败记录 issue | 私有伴生仓的 GitHub Issues（认领里只存链接，以后换 Linear 成本很低） |
| task 分支、WIP 备份 | 私有伴生仓 `refs/backups/<设备>/*`，**不再推公开 origin** |

- 推私有仓之前一律经 `git-private-backup-mirror.ts` 的 fail-closed 可见性门禁：只有私有仓库或本机路径放行。
- 私有仓不可达或门禁拒绝时，结果按「未知」处理：认领状态未知时，先延后再按本机放行；deploy-ready 未知时，不派发跟进部署。
- 外部贡献者的 PR 直接合进公开仓的 main，各设备经定时 ff-only 拉取拿到。

## 配置（按仓库，存于本机 git config）

全部键在 `kanban.crossDeviceSync.*` 下，用 `kanban cross-device-sync setup` 写入（`git config` 同样可以）：

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `publicRemote` | `origin` | 发布 main 的公开远端 |
| `coordinationRemote` | 无 | 私有伴生仓的远端名；setup 时 fail-closed 核验私有 |
| `autoRefresh` | `true` | runtime 是否自动 ff-only 拉取 |
| `publishBaseOnLanding` | `false` | skill 落地时是否先条件推送公开远端 |
| `autoDeploy` / `autoDeployAuthorizationQuote` | `false` / 无 | deploy-ready 前进后是否派发「跟进部署」agent 任务；开启时必须登记用户授权原话 |
| `deployReadyPlatforms` | 空 | deploy-ready 与分批判绿要求的平台；为空时有任一平台即可 |

每台设备各自配置。主仓添加私有远端的命令：

```sh
git -C <主仓> remote add kanban-private https://github.com/<owner>/<repo>-private.git
kanban cross-device-sync setup --repo <主仓> --coordination-remote kanban-private
```

## 拉取

- **ff-only 拉取**（`refresh.ts`）：只做三种安全推进。
  - 本地与远端相同，或本地领先：不改动。
  - 本地是远端的祖先：快进。分支已被检出时，要求工作树干净、没有进行中的 git 操作；分支没被任何工作树检出时，用 `update-ref` CAS。
  - 分叉：只报告，交给 base-branch-sync 吸收。
- **写入时机**：写入只在与 skill 共用的 base ref 锁内进行。锁是 git common dir 下的 atomic mkdir，runtime 只做非阻塞尝试，绝不等待、绝不偷锁。skill 独立备用路线接管时也跳过。
- **何时拉**：
  - runtime 每 5 分钟对已登记项目串行拉一轮，并同步协调 ref 与两份 notes；
  - 新建任务工作树前先拉一次（fetch 超时 8 秒，失败不阻塞）。
  - 测试进程默认用 `KANBAN_CROSS_DEVICE_AUTO_REFRESH_DISABLED=1` 关闭自动拉取。
- **依赖清单**：快进区间里的依赖清单变化会写进结果（`changedDependencyManifestPaths`），提示在该仓库补装依赖。

## 协调 ref 的写入

- 所有写入都是对单个 ref 的 compare-and-swap（`--force-with-lease=<ref>:<预期旧值>`），最多重试三轮。
- 服务端并发写同一 ref 时的锁冲突（`reference already exists`、`cannot lock ref`）同样按 CAS 落败处理，重读后再试。
- 绿水位与 deploy-ready **只单调推进**：新值必须是远端当前值的后代；祖先不回退，分叉不覆盖。
- 红灯认领：
  - ref 指向一个认领提交，树里只有 `claim.json`，父提交是上一任认领。
  - 他人持有且仍在租约内（默认 2 小时）时不可认领；租约过期或已解决后可以接管。
  - 判绿覆盖了红提交（红提交是新绿水位的祖先）时，标为已解决。
- 测试列车：
  - 判绿时写判绿证明 notes，并推进绿水位与 deploy-ready（`train-integration.ts`，接在 runner 写水位之后）。
  - 派修复前过认领门：他人持有时延后，记为 `deferred_claimed_by_other_device`，不计入重试次数。认领状态未知时先延后两次再放行。本机认领成功并建卡后，在私有仓开失败记录 issue。

## 部署影响（`deploy-impact.ts`）

| 类别 | 程序化判据 | 可被分批越过 |
| --- | --- | --- |
| `none` | 只改文档、测试、计划，或只影响静态页面的 web-ui 源码 | 是 |
| `restart-only` | 其余运行时代码 | 是 |
| `dependencies` | `package.json`、lockfile | 是 |
| `session-continuity` | `AGENT_SESSION_PTY_HOST_WIRE_PROTOCOL_VERSION` 赋值行变化，或 hook 协议入口变化 | 否 |
| `state-migration` | 任何 `*SCHEMA_VERSION` 赋值行变化 | 否 |
| `peer-protocol` | `PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION` 赋值行变化 | 否 |
| `other` | 程序不判；由 agent 声明并用文字说明 | 否 |

- **收尾声明**：任务收尾时用 `kanban cross-device-sync declare-impact` 声明，写进 git notes，按提交标注，可以事后追加更正。两台设备并发写时以 `cat_sort_uniq` 合并，两条都保留。
- **部署计划**：`kanban cross-device-sync deploy-plan` 沿 first-parent 链逐个落地计算有效类别。
  - 有效类别 = 声明 ∪ 分类器，只收紧不放宽。
  - 分歧（分类器有而声明没有，或反之）单列出来，用于改进分类器和收尾提示。
  - 第一个含不可越过类别的落地之前的提交是分界点。只有分界点已有判绿证明（满足 `deployReadyPlatforms`）时，才可以先自动部署到分界点。

## 跟进部署（`deploy-follow.ts`）

- **派发条件**：定时拉取同步协调状态后，比较 deploy-ready 与该项目当前部署的源提交。
  - 有新版本，且开启了 `autoDeploy` 并登记了授权原话时，经 Kanban CLI 创建并启动一张「跟进部署」任务。
  - 同一个 deploy-ready 只派发一次，记录在 `lastDeployFollowDispatchedFor`。
- **任务内容**：该任务由 agent 执行。
  - 先读部署计划、按类别处理阻塞项；
  - 再按 `cline-kanban-local-deploy` skill 部署；
  - 部署后用 `kanban deployment analyze` 监控，出现不可接受的退化时重新部署上一个提交回滚。
- **默认关闭**：local deploy skill 规定自动投递不产生部署授权，所以这个开关必须由用户在每台设备上显式开启并登记原话。

## 不在本期

- triage 与去重 agent：复用稳定的 cache 前缀，按纪元重建。
- 经私有仓存储转发的 task 迁移：现有 peer 认领是 B→A 单向发起，冻结与围栏需要 B 能连到 A。
- Kanban 看板状态的跨设备同步。
