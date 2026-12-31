# 测试执行与 Git 安全契约

测试文件继续留在对应业务领域目录中。文件后缀只区分执行形态，不再为 Git、文件系统和进程能力分别建立命名体系。

命令用量分析集成测试通过 `PATH` 调用 `python3`，分析器要求 Python 3.11 及以上。测试使用独立的临时 HOME，依赖用户目录或版本管理器变量的 shim 可能选错版本。保留目标 Node 及 npm 的优先级，将含真实 `python3` 的 Python 专用 bin 目录放在系统旧版本和 shim 之前。仅调整本次测试或部署的环境。主线列车与部署后的全量验证会在开跑前自动做同样的检查，不满足时报告环境故障，不记为测试失败。

启动前核对三条命令的路径，并用空的 HOME 和精简环境检查 Python 返回的版本与退出码（POSIX shell）。

```sh
command -v node npm python3
node -p 'process.execPath'
(
  probe=$(mktemp -d) || exit 1
  trap 'rmdir "$probe"' EXIT
  env -i PATH="$PATH" HOME="$probe" USERPROFILE="$probe" PYTHONUTF8=1 \
    python3 -B -c 'import sys; print(sys.executable, sys.version); sys.exit(int(sys.version_info < (3, 11)))'
)
```

| 文件后缀 | Vitest project | 执行约定 |
| --- | --- | --- |
| `*.test.ts` | `precommit-safe` | 普通测试；允许在每个测试独占的临时目录中读写，也允许通过统一 fixture 使用真实 Git。独占 `heavy-test` 槽位且 ≥ 8 核时最多 4 workers，否则 2 workers。 |
| `*.integration.test.ts`（默认） | `runtime-integration-parallel` | 独立 temp dir + 随机端口的隔离集成测试。`fileParallelism: true`，独占 `heavy-test` 槽位且 ≥ 6 核时最多 3 workers，否则 2 workers。 |
| `*.integration.test.ts`（显式清单） | `runtime-integration-serial` | `test/runtime-integration-serial-files.ts` 清单（tmux、真实 PTY host、Playwright、打包态运行时、canary 与墙钟/RSS 绊线）。单 worker 严格串行。 |

> **向下兼容**：`--project runtime-integration` 由 canary runner 自动展开为 `--project runtime-integration-parallel --project runtime-integration-serial`，既有命令与单文件调用方式完全不变。

## 内核写锁隔离

根 Vitest 的 setup 为每个测试文件创建临时锁目录。默认 `LockedFileSystem` 与通过 Node 预加载启动的子进程、打包 CLI 共用这个目录，测试结束后一起回收。自行构造子进程环境时保留 `NODE_OPTIONS`，追加预加载参数时保留原值。跨进程竞争回归见 `test/runtime/filesystem-kernel-write-lock-isolation.test.ts`。需要校验目标路径边界的用例仍用 `LockedFileSystem.forIsolatedTestDirectory`。

`test:policy` 对可静态识别的 Node 内联模块、tsx 脚本、打包 CLI 和 fork 调用检查手写环境里的预加载。扩展隔离 fixture 时保留它附加的 PTY 预加载参数。动态拼接的启动参数和环境须由相应的集成测试验证。生产锁位置由系统账号决定。只改 `HOME`、`NODE_ENV` 或 Vitest 标志无法隔离锁，禁止用这种方式在真实账号目录试写。

## 宿主测试资源并发闸门与受影响检查（Tier 1）

根项目的 `npm test` 通过宿主并发闸门运行 `test:guarded`，包括 AST 策略检查和防止误改宿主仓的 mutation canary。禁止直接运行 `npx vitest`。根 Vitest 排除 `web-ui/**` 和 `packages/**`，Web UI 用 `npm run web:test` 或 `npm --prefix web-ui run e2e`，桌面壳用 `npm --prefix packages/desktop run typecheck` 和 `npm --prefix packages/desktop run test`。

为防止多 worktree / 同机多 Kanban 实例并发全量测试把宿主压至高负载假红，根测试、`web:test` 与 `typecheck`/`web:typecheck` 默认接入宿主机共享并发闸门（`test/utilities/host-test-resource-concurrency-gate.ts`，POSIX 锁根 `/tmp/cline-kanban-host-test-gate-<uid>/`）：

- `heavy-test`（默认容量 `1`，`KANBAN_TEST_HEAVY_SLOT_LIMIT`）：全量根测试套件（`check:full` / `test:full`）、`runtime-integration-serial` 与未限定/宽范围集成测试；独占持有期间设置 `KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE=1`；
- `medium-test`（默认容量 `1`，`KANBAN_TEST_MEDIUM_SLOT_LIMIT`）：`web:test:full`、`web:test related`、> 12 文件的 `web:test`、纯 `precommit-safe` 关联/目录/批量/全单测（`npm run test:precommit`、`check:task` 单测）以及 > 12 文件的显式非串行隔离并行集成测试（`--project runtime-integration-parallel` 或 `check:task` 选中的非串行集成集）；以保守 `maxWorkers: 2` 运行，彻底避免被 25+ 分钟的根全量/列车队头阻塞；
- `light-test`（默认容量 `3`，`KANBAN_TEST_LIGHT_SLOT_LIMIT`）：显式传入 ≤ 12 个非串行测试文件的定向运行；
- `typecheck`（默认容量 `2`，`KANBAN_TEST_TYPECHECK_SLOT_LIMIT`）：`tsc --noEmit`（自动启用工作树外增量缓存 `~/.cline/kanban-test-ephemeral/tsc-cache/`）。
- 环境变量：`KANBAN_TEST_RESOURCE_GATE=off` 跳过闸门（CI 与隔离测试子进程默认豁免）、`KANBAN_TEST_RESOURCE_GATE_DIR` 覆盖锁根、`KANBAN_TEST_LOW_PRIORITY=1` 降低后台测试优先级、`KANBAN_TSC_INCREMENTAL=off` 关闭增量缓存、`KANBAN_CHECK_TASK_MAX_PRECOMMIT_FILES` 覆盖 `check:task` 的 `precommit-safe` 单测扇出上限（默认 `60`，`0` 为不设上限）。

根 `package.json` 只改脚本、描述等字段时保留 `web:typecheck`，其他文件照常参与选测。依赖、引擎、模块解析或 Web 配置读取的版本号有变化，或无法比较基准和工作树时，仍跑全部网页测试。超预算清单只在 Tier 1 汇总中提示，高扇出路径和本机无法覆盖的平台由交回规划器统一提示。

日常单卡开发与 RVF 前检优先使用受影响检查（Tier 1），避免重复全量回归与无关的 `web:test`：

```bash
npm run check:task                # biome + 增量 typecheck + 按需 web:typecheck/web:test + 受影响根单测与领域集成测试
npm run test:affected             # 仅跑受影响测试部分（含 --base <ref> / --json-plan）
npm run check:full                # 显式全量检查（biome + typecheck + 根全套测试）
npm run check:full:incremental    # 断点增量全量检查（修复循环优先复测失败项与精确失活集，web:test 命中子树收据 0s 复用）
npm run test:full                 # 显式全量根测试（支持透传 -- --project runtime-integration-parallel 等参数）
npm run test:full:incremental     # 仅根测试断点增量补测（跳过静态与 web）
npm run web:test:full             # 显式全量前端测试
npm run train:run                 # 单飞运行基线集中测试列车，推进当前平台 last_green_<platform>_sha 并签发可被本地部署 0s 复用的共享收据
npm run train:status              # 只读查询各平台水位与最近一趟列车结果
npm run train:triage              # 对失败列车执行 2/2 隔离排抖、二分归因与选项 A 处置路由
npm run test:integration:parallel # 仅跑可并行集成测试档（看板 Agent 需带 KANBAN_ALLOW_FULL_TEST_SUITE=1 或经 test:full）
npm run test:integration:serial   # 仅跑串行集成测试档（看板 Agent 需带 KANBAN_ALLOW_FULL_TEST_SUITE=1 或经 test:full）
npm run test:profile:slow         # 输出慢测试 Top 20 榜单
```

**全量重型测试可达性护栏**：为防止看板任务 Agent 或简化 RVF 审核席习惯性误跑全量重型回归：
- 简化 RVF 审核席启动器自动注入 `KANBAN_RVF_REVIEWER_SESSION=1` 并剥离 `KANBAN_ALLOW_FULL_TEST_SUITE`，所有无文件过滤的全量套件一律硬拦截（仅允许定向单文件与 `vitest related`）。
- 看板任务 Agent 会话（存在 `KANBAN_TASK_ID` / `CLINE_KANBAN_TASK_ID` 且非 CI、非本机部署 `KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID`）默认拦截无文件过滤的 `npm run check`、`npm test`、`npm run test:integration*` 与 `npm run web:test`，引导改用 `npm run check:task` / `npm run test:affected` / `npm run test:precommit` 或显式 `npm run check:full` / `npm run check:full:incremental` / `npm run test:full` / `npm run web:test:full`（或 `KANBAN_ALLOW_FULL_TEST_SUITE=1`）。普通人工终端与 CI 不受影响。

完整架构与基线集中测试列车 / Monitor AI 契约见 [docs/mainline-test-train-and-resource-gated-testing.md](../docs/mainline-test-train-and-resource-gated-testing.md) 及 `.codex/skills/cline-kanban-mainline-test-monitor/SKILL.md`。

## 测试输出模式

看板任务 Agent 会话自动使用紧凑输出。普通终端与 CI 沿用工具默认值，显式设置 `KANBAN_TEST_OUTPUT` 可覆盖自动选择。

```bash
KANBAN_TEST_OUTPUT=compact npm run check
KANBAN_TEST_OUTPUT=compact npm run test:guarded -- --project precommit-safe <file>
KANBAN_TEST_OUTPUT=compact npm run web:test -- <file> -t '<用例名>'
KANBAN_TEST_OUTPUT=full npm run web:test -- <file>
```

紧凑模式在 Vitest 保留最终计数、失败用例 stdout/stderr、错误与堆栈，并显示根测试软档告警及 GitHub Actions 注解。整轮出现未处理错误时，会补发 Vitest 已捕获的相关文件日志。错误缺少文件归属时，会补发未完成文件及无归属的日志。Biome 显示 error 和检查摘要。根测试继续经过静态策略与宿主仓 canary。`full` 恢复 Vitest 默认 reporter 与用例日志，并显示 Biome 的 warning/info。命令行 `--reporter` 会按 Vitest 自身规则替换配置里的 reporter 列表。

排查通过用例日志时，直接设置 `KANBAN_TEST_OUTPUT=full` 可同时恢复默认 reporter 和日志输出。单独传 `--reporter` 或 `--silent=false` 只会覆盖对应一项配置。

## Git 测试必须使用统一 fixture

Git repository mutation safety 基础设施集中在 `test/git-repository-mutation-safety/`。真实 Git 测试只能通过 `isolated-git-test-workspace-fixture.ts` 操作仓库；测试文件不得直接执行 literal `git` binary。

fixture 为每个测试创建独立 root、HOME、USERPROFILE、XDG config 和 temp，清除继承的全部 `GIT_*`，禁用 system config、交互和宿主 hooks，并限制 cwd、git-dir、common-dir、worktree、remote、alternates 与 cleanup 都留在 fixture root。integration 子进程需要访问测试仓库时，使用 fixture 的 `createIsolatedChildProcessEnvironment`，不得原样继承 `process.env`。

验证已有 Done 卡的历史投影时，在隔离 HOME 下经 `mutateWorkspaceState` 预置初态；整板 `workspace.saveState` 受结案保护，不能用它创建结案历史。参见 `runtime-state-stream.integration.test.ts` 的元数据用例。

## 静态策略与宿主仓 canary

`npm run test:policy` 使用轻量 TypeScript AST 检查测试源文件：

- Git fixture 和 repository canary 之外不得直接执行 literal `git`；
- 子进程不得通过 `env: process.env` 或 `{ ...process.env }` 直接继承完整父环境；
- 真实测试 Git 不得使用 production `createGitProcessEnv`。
- tmux 调用必须经 `isolated-test-owned-tmux-server.ts`，不得直接启动 literal tmux executable；禁止任何子进程使用 literal `kill-server`，包括动态 executable 与 `promisify(execFile)`。

策略没有注释豁免；需要新的 Git 测试能力时扩展统一 fixture 并补充 fixture 自测。

`npm test`、`npm run test:precommit`、`npm run test:integration` 与 `npm run test:watch` 都通过 invoking-repository mutation canary 启动 Vitest。canary 在测试前后比较 worktree/git-dir/common-dir、symbolic HEAD、HEAD OID、local config、index、porcelain v2 status 与 dirty/untracked 内容 hash。检测到漂移时 fail closed，保存脱敏报告，绝不自动恢复宿主仓库。

tracked 内容证据使用 `git diff --binary --full-index HEAD --` 的完整 OID，避免对象库增长引起的缩写长度变化被误判为内容漂移；tracked / untracked 的真实内容变化仍通过内容 hash 检出。

## tmux 测试的 socket 与清理归属

公共 Git fixture 和 canary 的子环境清除 `TMUX`、`TMUX_PANE`，并将 `TMUX_TMPDIR` 指向各自私有临时目录。fixture 禁止调用方重新覆盖前两项。仅设置 `TMUX_TMPDIR` 不够：继承的 `TMUX` 仍可能指向生产 socket。

需要 tmux 时使用 `createIsolatedTestOwnedTmuxServer(fixture.createIsolatedChildProcessEnvironment())`。它在短路径私有目录创建唯一 server，所有原生命令显式使用 `-S <socket> -f /dev/null`，不加载宿主配置；通过 `runTmuxCommand([...])` 启动和查询。`capture-pane -S -200` 是滚动参数，不能代替位于子命令前的 server socket 参数。

在 `finally` 调用 `server.cleanup()`：它核对目录和 socket 的设备/inode、原始 server PID 与会话 ID，再逐一 `kill-session`。归属变化时拒绝清理并保留现场；成功清理可幂等重入。使用 `kill-server` 或把另一个 `-S/-L` 作为全局参数传入 fixture 都会被拒绝。需要隔离的派生执行器也必须接受并使用该绝对 socket；不能只依赖它继承 `TMUX_TMPDIR`。

`isolated-tmux-cleanup-preserves-parent-server.integration.test.ts` 从自有父 server 注入真实 `TMUX`、pane 和目录，验证正常完成、业务异常、watchdog SIGTERM 后子 server 被清理且父 sentinel/PID 保留；另测 socket 被替换时拒绝操作。CI 显式安装 tmux。Linux/macOS 运行此回归，Windows 跳过；它不接触生产 default server。

AST 策略覆盖直接 import、命名别名、namespace、任意作用域的 `promisify` 绑定、直接 `promisify(execFile)(...)`，以及参数或 shell 字符串中的 literal tmux/`kill-server`。它不是任意动态生成脚本的安全沙箱。事故证据、临时私有 socket 恢复与登录入口衔接见 [tmux 测试隔离与服务恢复](../docs/tmux-test-isolation-and-private-service-login-restoration.md)。

## 派生真实 runtime / CLI 的 integration 测试必须收口子进程

启动 helper 超时后只 reject 不 kill，晚到 banner 的 runtime 会变成 ppid=1 的长寿孤儿（单个约 350 MB）。共享收口在 `test/integration/runtime-integration-test-spawned-child-process-lifecycle.ts`：

- spawn 出的每个子进程都登记到本文件的 `createSpawnedChildProcessRegistrySigkilledAfterEachTest()`，并在 `afterEach` 里 SIGKILL 仍在运行的子进程、等到退出；它先于 fixture 的 `onTestFinished` cleanup 执行，顺序天然是「先杀进程、再删隔离 HOME」。
- 等启动 banner 用 `waitForRuntimeServerStartupBannerOrSigkillChild`（失败分支先 SIGKILL 并等退出再 reject）；判退出用 `hasChildProcessExited`（被信号结束的进程 `exitCode` 为 null）。启动等待放宽后，用例超时用 `computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts` 按冷启动次数计算，并挂在 `describe(name, { timeout }, fn)` 上——给 `it(title, fn, <标识符>)` 传非数字字面量会让 biome 放弃 test-call 排版、重缩进整个用例体。
- `test/integration/shutdown-ipc-hook.cjs` 把 IPC 断开（vitest worker 被杀）当作父进程死亡：已装 SIGINT 处理器则发一次 SIGINT 走优雅关停并设兜底退出，仍在启动则立即退出。

独立 PTY host 故意跨 runtime 退出保活，不能用 runtime 的退出确认替代它的清理。统一 Git fixture 的
`createIsolatedChildProcessEnvironment` 会注入测试专用 preload：host 进入主程序前登记 fixture nonce、
owner/host 启动世代与 socket，并持有独立的 owner 连接。fixture 清理先关闭测试寿命、等待宿主与假 Agent
真实退出，再删除 HOME；worker 突退时由 host 自动启动短命回收进程，无需执行原 worker 的 `finally`。
直接启动 host 的测试使用 `test/utilities/isolated-test-owned-pty-host-lifetime.ts` 的同一寿命 helper。

回收在同一非 controller socket 连接核验 host 实例，再请求原子离线全停；活 controller 不被抢占，沿用
host 的 SIGTERM 与 5 秒 SIGKILL 进程组升级。每轮回收最多 30 秒，缺证保留 `unknown` 和 fixture，不能把
调用关闭、删除目录或 ps 失败写成已退出。owner 补证最多重试 6 次，自动回收控制器最多重启 3 次；
`test:guarded` 启动和结束时自动补证尚未完成的持久记录，fixture 关停写入也会恢复 owner 补证，重复执行幂等。
记录缺省放在调用者 HOME 的 `.cline/kanban-test-ephemeral/isolated-test-pty-lifetime-records`（位于生产运行目录 `.cline/kanban` 之外，避免污染部署状态备份）；canary 在隔离 HOME 前绑定
这个持久根，也可用 `CLINE_KANBAN_TEST_PTY_LIFETIME_RECORDS_DIRECTORY` 指定持久证据目录。
正常回收保留 host 退出记录及只追加的尝试日志（后续补证不抹去失败），已完成的历史寿命目录由启动/收尾恢复无损归档至 `archived-completed/` 移出热扫描集，同时清理已空的 `fixture-root-index/<sha256>/` 目录；无 host 的寿命目录自动删除。此规则仅由测试环境的 `NODE_OPTIONS` 启用，
生产 PTY 跨 runtime 重启的行为不变。测试侧 owner 重接、回收控制器中断和故障矩阵见
`isolated-test-owned-pty-host-lifetime.integration.test.ts`。

## Codex 后台终端等待的真实原生检查

Codex 后台终端等待有独立的真实原生集成用例：模型使用隔离的本地 HTTP fixture，不调用外部模型；分别验证静默后的 `idle_stall` 误判，以及真实 Stop hook 返回继续要求、主工具执行后连续 `write_stdin` 静默等待的误判。两者都核对原回合与缓存保留、派生交棒撤销及无浏览器的持久列恢复；HOME、CODEX_HOME、CODEX_SQLITE_HOME 全部隔离。通过以下入口启用，证据目录保存 Stop payload、原生转录与纠偏前后摘要，必须使用持久路径：

```sh
KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY=/absolute/path/to/codex \
KANBAN_CODEX_BACKGROUND_WAIT_EVIDENCE_DIRECTORY=/absolute/persistent/background-wait-evidence \
npm run test:guarded -- --project runtime-integration test/integration/codex-native-background-terminal-wait.integration.test.ts
```

## 手机后台 Codex 首发的真实浏览器检查

手机后台 Codex 首发的真实浏览器检查按需启用，会调用真实模型。它通过隔离 Git fixture、HOME 和 Codex 配置覆盖
All Projects 的同项目／跨项目创建，以及单项目对照；不打开任务详情，以原生转录验收完整正文、唯一首发及 Plan Mode。
先设置下列环境变量，再运行 guarded 用例（证据目录须为持久路径；凭据文件只读，测试不打印其内容）：

```sh
export PLAYWRIGHT_BROWSERS_PATH=/absolute/path/to/playwright-browser-cache
export KANBAN_RUN_MOBILE_CODEX_BACKGROUND_STARTUP_BROWSER_CHECK=1
export KANBAN_MOBILE_CODEX_STARTUP_EVIDENCE_OUTPUT_DIRECTORY=/absolute/persistent/codex-startup-evidence
export KANBAN_MOBILE_CODEX_STARTUP_AUTHENTICATION_FILE_PATH=/absolute/path/to/codex/auth.json
export KANBAN_MOBILE_CODEX_STARTUP_BINARY_PATH=/absolute/path/to/codex
export KANBAN_MOBILE_CODEX_STARTUP_MODEL_ID=<当前账号可用模型>
npm run test:guarded -- --project runtime-integration test/integration/codex-mobile-background-startup-real-browser.integration.test.ts
```

运行期间不要编辑调用仓库的文件，否则 mutation canary 会把 agent 同时编辑产生的状态变化判为测试污染。
额外设置 `KANBAN_MOBILE_CODEX_STARTUP_USE_PACKAGED_RUNTIME=1` 可验证当前工作区的打包产物；须先在独立的
`dist` 与 `web-ui/dist` 目录完成构建，不能通过指向在线实例的软链接覆盖其构建目录。

## 负载敏感的墙钟 / 资源断言

本机高负载（load 15–33 / 10 核）下，根 `npm run check` 曾因计时与内存阈值断言时绿时红，而产品语义并没有被违反（task df9d8 的分析与两路复核见交接目录 `task-df9d8-load-sensitive-timing-test-two-tier-deadline-plan-independent-validity-reviews-2026-10-04/`）。新增或修改这类断言时按下面的类别处理。

| 类别 | 例子 | 处理 |
| --- | --- | --- |
| A 产品契约 | CLI 硬超时以 124 退出 | 契约特征（exit code、文案）严格断言；计时精度用假时钟单测钉住（`cli-hard-timeout-fires-exit-code-124-with-fake-timers.test.ts`），集成测试里以事件为锚点度量（挂起服务器收到首个请求 → 退出），不从 spawn 起算 |
| B 测试侧等待 | 等 CLI 退出、等浏览器打开桩、等 PTY 输出 | 两档：超过软档只告警，超过硬档才失败。纯「终会发生」的等待（WS 连接、Worker 冷启动、`vi.waitFor`）直接放宽成单档 |
| C 性能绊线 | 洪水输出下的回显延迟、十万条档案首页查询 | 两档，并按 D1-b：GitHub Actions 上超过软档即失败（与改动前一致），本地超过软档只告警 |
| D 资源阈值 | 等待挂起 runtime 时 CLI 的 RSS | 以事件为锚点按阶段采样、设最低有效样本数；数值两档 |
| E 反向断言 | 等 N ms 后断言「没发生」 | 不放宽。负载下只会漏报、不会误报；改动既有正向又有反向观察的用例时保留观察屏障 |
| F 就绪竞态 | 第一次采样时子进程还没 fork 出来 | 改成显式等待就绪条件 |
| 行为契约写成了计时 | 「不空等沉降窗」「send 不等整轮完成」 | 改成确定性断言（假时钟、结构断言、顺序断言），不进两档 |

**共享设施**：`test/utilities/load-sensitive-wall-clock-two-tier-deadline.ts`（`waitForConditionWithinLoadSensitiveTwoTierDeadline` / `judgeMeasuredElapsedAgainstLoadSensitiveTwoTierDeadline`，`now` 与 CI 判定都可注入）；子进程退出用 `runtime-integration-test-spawned-child-process-lifecycle.ts` 的 `waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline`（超过硬档先 SIGKILL 并确认退出再抛错）。

**取值规则**（静态常量，不按负载缩放）：
- 软档保持原值，含义是「未过载机器上的正常上限」；硬档取 max(软档 × 4~6, 负载下实测最坏值 × 2)，并按真实计时锚点落在下一个产品兜底的正确一侧。例：命令型 CLI 从 spawn 起算硬档 45s，产品默认硬超时 35s 从 `run()` 起算；124 用例硬档 30s 低于它的 tRPC 60s，硬超时失效时不会被 tRPC 超时「救」成 exit 1。前提是测试 env 剔除了继承的 `KANBAN_CLI_*_TIMEOUT_MS`。
- CI 与本地用同一套常量，唯一例外是 C 类在 CI 上严格执行软档（`strictAtSoftDeadlineWhenRunningInContinuousIntegration`）。
- 硬档不按 loadavg 拉长。宿主 CPU 争用信号（loadavg、窗口内 `os.cpus()` busy 比例）**只写进 annotation 作诊断，绝不参与判定**：2026-10-05 实测进程内忙循环比值、窗口内 busy 比例、参考子进程定时器迟到都不可靠（同一负载下 busy 比例在 0.47–0.97 之间跳；macOS 定时器合并让参考进程恒迟到约 20ms），拿它们放过失败会制造新的假通过。
- **外层预算必须闭合**：内层等待放宽后，`testTimeout`（15s）与 hook 默认（10s）会先触发。每个用例的超时 = 准备 + 各次等待的硬档 + 清理 + SIGKILL 确认；多次 CLI spawn 按累计预算计（`computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts` 的 `cliChildProcessSpawns`：每次按软档 × 2，外加一个硬档），不按「次数 × 硬档」。超时挂在 `describe` 上，或用 `it(title, fn, <数字字面量>)`：`it(title, { timeout: <表达式> }, fn)` 在首行超过 120 列时同样会让 biome 重缩进整个用例体。

**D1-b 的理由**：本地高负载下，消费端被抢走 CPU 造成的积压与真实退化同一量级，没有可靠信号能区分二者；CI 机器负载可控，保留改动前的全部判别力。回显延迟当年的三个根因另有确定性用例守护（`session-manager-output-fanout.test.ts`、`terminal-output-normalization.test.ts`）。代价：同一份代码本地与 CI 判据不同。

**告警出口**：超过软档时 helper 先 `await context.annotate(..., "load-sensitive-soft-deadline-exceeded")` 再决定是否抛错（失败路径不等未完成的 annotation）。`vitest.config.ts` 显式写了 reporters（`agent`/`default` + CI 上的 `github-actions` + `test/vitest-reporter-load-sensitive-soft-deadline-exceeded-end-of-run-summary.ts`），运行末尾打印至多 20 行的汇总块，分「通过但超过软档」与「失败用例此前的软档告警」两段。命令行传 `--reporter` 会整体替换配置里的 reporters，汇总块随之消失。设置 `KANBAN_TEST_LOAD_SENSITIVE_WALL_CLOCK_MEASUREMENTS_JSONL_OUTPUT_PATH` 时，每次两档判定（含未超软档的）都追加一行 JSON，用于在负载下标定硬档。

**明文承认的代价**：
- CLI RSS 用例的绝对值硬档从 512MiB 放宽到 768MiB（待标定），「基线已高 + 中等增长」（例：450→650MiB）不再判失败；补偿是锚点后基线起算的增长判定（软 64MiB / 硬 256MiB）。
- B 类软档只告警后，命令型 CLI 启动变慢不再在本地失败；补偿是 `cli-entrypoint-static-import-closure-excludes-lazily-loaded-runtime-server-stack.test.ts`，确定性断言 `src/cli.ts` 的静态 import 闭包不含懒加载的 server 栈（25ba59f 类退化）。
- 通过路径变长（RSS 用例 tRPC 800ms→3000ms、两条空转用例补了 bootstrap 各多一次 runtime 冷启动）；真实回归让整批 CLI 都挂到硬档时，CI job 可能撞上 `test.yml` 的 job 上限（20 分钟，正常用时 8–10.5 分钟）被取消，而不是给出红色报告——本地 check 与 RVF 仍会明确失败。
- 残余 flake（要改产品才能修，未处理）：`canReachKanbanServer` 写死 `AbortSignal.timeout(1_500)`（`src/cli.ts`），「opens only for launch invocations」在负载下仍可能因此误判 server 不存在。

## 判读全量套件里「看似无关」的失败

断言一条失败「与本次改动无关」之前，先确认它不是被本次改动所在文件的副作用跨文件触发的（典型形态：某测试文件写 localStorage 后不清理，让另一个文件里毫无关系的用例失败——2026-07 实证）。注意：当时归因的机制解释（vitest setup 的 Map mock 跨文件沿用）在 2026-08 经对照实验未能复现——vitest 4.1.0 + Node 22 下 jsdom 环境每文件重建、Map mock 实际未安装；机制存疑，事件与教训仍成立。基线复跑能证明「改动前就失败」，但证明不了「与改动文件无因果关系」；两者表面同时成立、实际存在因果的情形真实发生过。

## 命令

远程访问省流的专项浏览器、网络整形和五分钟矩阵已作为任务验收材料归档，不纳入常规回归或类型检查。日常修改只运行受影响的功能回归；归档位置和需要重新测量的范围见 `docs/remote-access-bandwidth-implementation-and-validation.md`。

### 旧 RVF 历史与通用会话回归

`task-rvf-history-through-cli-and-api.integration.test.ts` 用隔离 HOME 和 Git fixture 验证旧完成、失败、未完成、缺损及离线重建，只读 API/CLI 不调用旧生产方。通用投递、人工 rewind、原生 fork、配置同步与迁移继续使用各自用例。

`retired-rvf-history-packaged-runtime-restart.integration.test.ts` 验证真实打包运行时的两次冷启动：原始历史、队列与账本逐字保留，不启动 Agent、不恢复旧执行。先按 `AGENTS.md` 隔离两处构建输出，再指定实际构建的 CLI：

```bash
KANBAN_RETIRED_RVF_HISTORY_PACKAGED_RUNTIME_CLI_PATH=/持久验证目录/dist/cli.js \
  npm run test:guarded -- --project runtime-integration \
  test/integration/retired-rvf-history-packaged-runtime-restart.integration.test.ts
```
