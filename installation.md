# Installation

本文件是 Kanban 安装的单一出处：终端用户安装、以及从源码 checkout 做开发安装。
日常开发工作流（dev server、dogfood、tmux 长驻启动）在 [`DEVELOPMENT.md`](./DEVELOPMENT.md)；面向 coding agent 的命令与架构导航在 [`CLAUDE.md`](./CLAUDE.md)。

## 终端用户安装

```bash
# 免安装直接跑
npx kanban

# 或全局安装
npm i -g kanban
kanban
```

在任意 git 仓库根目录执行。Kanban 会检测已安装的 CLI agent 并在浏览器中拉起一个本地服务器，无需账号或额外配置。

使用 Google Antigravity 时，先安装 Antigravity CLI 并确认 `agy --version` 可运行，再在看板的 Agent 选择器选择 **Google Antigravity**。首次登录及工作区信任可按原生终端提示完成。已验证版本为 `agy 1.5.20`。 [Antigravity CLI 安装与登录](https://antigravity.google/docs/getting-started?tab=cli)

Plan 开关用于新会话起步。按 ID 续接后可在终端用 `Shift+Tab` 切换模式；后续消息可直接从终端输入，程序化投递的原生送达确认目前覆盖首条提示词。 [Antigravity CLI 执行模式](https://antigravity.google/docs/cli/modes/)

## 从源码做开发安装

### 前置要求

- **Node.js**：`package.json` 的 `engines` 声明 `>=22`，这就是支持下限；CI 在 ubuntu 与 macOS 的 Node 22 上验证。涉及新 Node API 的改动以 22 为下限考虑（Node 20 已停止维护，不在支持范围）。
- **npm 10+**
- **git**

### 工作树的软链与构建隔离

构建或安装前先查软链的 realpath。验证构建前，隔离根目录的 `dist` 和 `web-ui/dist`，分别设置 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY` 和 `KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY` 指向独立输出目录。安装前逐层检查 `node_modules`、包级目录（含 `@scope`）、`.bin` 及其入口，先移除指向工作树外的软链。即使顶层目录独立，`npm install` 仍可能沿内层软链改写主仓依赖，`npm ci` 可能清空主仓依赖。

### 安装依赖

本仓库是**一个 git 仓库里的三个互相独立的 npm 项目**，各有自己的 `package.json` 与 lockfile，必须分别安装：

| 项目 | 位置 |
| --- | --- |
| 运行时（CLI + 本地服务器） | `/` |
| Web UI | `web-ui/` |
| 桌面壳（Electron） | `packages/desktop/` |

一条命令装齐三处：

```bash
npm run install:all
```

该入口先检查三个项目的实际写入路径，全部通过后才依次安装。若手动分步安装，请在仓库根目录先执行同一检查。直接调用 `npm install` 或 `npm ci` 不会自动经过此检查。

```bash
node scripts/check-worktree-write-paths.mjs install . web-ui packages/desktop
npm install
npm --prefix web-ui install
npm --prefix packages/desktop install
```

若发现跨依赖目录的软链或无法解析的链接，先确认归属，只移开本工作树里的链接或含链接的依赖目录，再独立安装。不要清空链接目标。Git 关联工作树的根安装会跳过 Husky 初始化，避免改写共享 Git 配置。手动创建的工作树如果缺少 `.husky/_`，提交时可能没有自动检查，请先运行 `npm run check:task`。桌面项目的 `postinstall` 检查只保护后续原生依赖重建和补丁写入，无法保护此前的 npm 安装。

CI 走的是 `npm ci` 对三处分别安装，见 `.github/workflows/test.yml`。**在 `packages/` 下新增 workspace 时必须同步给该 workflow 补 install/test 步骤**，否则新 workspace 会悄悄掉出 CI 覆盖。

### 主仓快进后的依赖补装

快进只更新代码。[自动跟进的已部署主仓](docs/cross-device-git-sync.md#主仓依赖核对)每轮检查根与 `web-ui`，空闲时增量补装普通依赖，风险或失败在工作监控提醒。未覆盖的项目（含 `packages/desktop`）仍由合入方随即处理。先核对授权、占用与软链，使用 `node scripts/use-dependencies.mjs write npm install`，子项目在 npm 后加 `--prefix <目录>`。禁用 `npm ci`，装后核对锁文件未变。没有主仓安装授权时在任务目录隔离安装并汇报。

同版本号的 Git 依赖换了提交 SHA 时，增量安装可能只更新隐藏锁文件，包内容仍旧，测试列车的依赖预检也识别不了。先确认安装授权与软链归属，把该包及对应的 `.bin` 入口移到工作树外备份，再增量安装。核对锁文件和入口执行权限并复测，失败时还原，通过后清理备份。

### 把当前 checkout 装成全局 `kanban` 命令

```bash
npm run link     # 构建并核验目标 runtime home 的结案协议，再更新全局入口
```

验证：

```bash
which kanban
kanban --version
```

两个容易踩的点：

- `npm run link` 会**先构建**。改完源码后要重新 `npm run build`（或再跑一次 `npm run link`），全局命令才会用上新代码。
- 在多个 worktree 之间切换时，只能从带有结案协议安装门禁的 checkout 执行 `npm run link`；它会先比较当前用户 runtime home 的协议下界与候选 `dist` 的能力，不兼容时保留当前全局入口和数据。
- runtime home 采用 v2 后，旧 checkout 中的历史 `npm run link`、直接 `npm link` 和旧版 `npx kanban` 不再是受支持的替换入口；旧脚本无法追溯加入新门禁。切换旧候选须经现行标准部署入口核验，且候选必须支持已采用的协议。不要删除协议下界或降级数据来强行安装。

移除全局链接：

```bash
npm run unlink
```

### 装完之后

- 跑起来做开发：`npm run dev:full`（详见 [`DEVELOPMENT.md`](./DEVELOPMENT.md)）
- 校验环境是否装对：`npm run check`（lint + typecheck + 测试）
