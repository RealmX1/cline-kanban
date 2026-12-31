# 在隔离目录恢复备份

| 要找回的内容 | 使用的备份 | 通过条件 |
| --- | --- | --- |
| 部署前的运行配置、数据库、工作区状态 | 部署执行目录及回执引用的备份 | 清单无错误，SQLite 检查通过，工作区可加载 |
| 结案时的提交、暂存区和工作文件 | 结案操作的有效归档 | 载荷摘要、字节数、HEAD、索引、路径、内容和权限一致 |
| 推送备份时的 Git 历史 | 私有协调仓的 `refs/backups` | 取回的提交号与选中引用一致，对象检查通过 |

「原话与决定」台账的加密备份另见[台账文档](../user-utterances-and-decision-ledger.md)，恢复步骤待补。

## 演练准备

在安装了依赖的本仓根目录，用 Node 22 和 Git，在独立的 Bash 或 zsh 会话执行以下准备段，再按需选择一节。在同一会话内操作，任一步失败都停止，保留诊断，不回填。只使用来源可信的备份，先核实实例、项目、时间和可用空间。清单能检测副本差异，无法证明来源可信。

```sh
set -eu
umask 077
drill=$(mktemp -d)
DRILL=$(cd "$drill" && pwd -P)
export DRILL
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export GIT_TERMINAL_PROMPT=0
```

确认临时目录与运行目录、备份、所有工作树互不包含。不要启动副本中的服务、执行恢复出的脚本或跟随其中的软链。回执、路径、远端地址和任务内容只供本机核对。以下命令只向临时目录恢复。正式回填须另获授权，先停相应写入方，保全现状，确认回退办法和允许损失的时间窗口。

## 部署前的状态保全

标准部署可在 `~/.local/share/cline-kanban/local-deployments/` 下查找执行记录，实际以本次部署路径为准。以下从默认运行目录的最近部署标记找到执行目录。若选择历史版本或自定义目录，按目标部署记录指定 `execution`。对照执行记录核实运行目录、主机、端口和部署版本。目录内的 `runtime-state-backup-receipt.json` 用 `currentEntryBackups` 指向各项副本，可能引用更早的执行。只复制本次的 `preserved-runtime-state` 会漏项。

```sh
execution=$(node -e '
  const p = require("node:path")
  const { sourceCheckoutPath: src } = require(process.env.HOME + "/.cline/kanban/last-deployed-source-commit.json")
  if (p.basename(src) !== "candidate-source-checkout") process.exit(1)
  console.log(p.dirname(src))')
test -f "$execution/runtime-state-backup-receipt.json"
node --import tsx src/deployment/local-deployment-execution-command-line.ts verify-backup \
  --execution-directory "$execution" --drill-restore-directory "$DRILL/state" > "$DRILL/report.json"
node -e '
  const r = require(process.env.DRILL + "/report.json")
  if (!r.ok || !r.drillRestore.performed || r.issues.length) process.exit(1)
  console.log(r.checkedEntryCount, r.checkedFileCount, r.checkedBytes,
              r.checkedSqliteDatabaseCount, r.drillRestore.workspaceCount)'
```

核对输出的条目数、文件条目数、字节数、SQLite 库数与已加载工作区数。检查私有报告中的 `drillRestore.loadedWorkspaceIds` 是否覆盖预期已初始化的项目。验证器检查归属、目录边界、权限、清单和 SHA-256，在临时副本上做 SQLite `quick_check`，再把文件重组到 `$DRILL/state/restored-runtime-home` 并读取工作区。缺失检查点、缺少前序副本或加载失败都不能算通过。

**回填前**停止目标实例及其自动拉起机制、部署和同步作业，确认关联的 Agent、独立终端宿主和后台命令已停止写入。核对运行时版本与状态格式、文件属主和权限。按同一回执成套恢复工作区索引、已保全的快照与提交日志、数据库，隔离旧库的 WAL/SHM，避免混入新旧数据。先验证工作区与任务映射，再恢复写入。

**边界**按文件保全，跨目录没有全局一致时刻。回执中的 `preservedInPlaceOrTransientEndpoints` 只记录原地保留或瞬态项，无法据此重建锁、活进程或未复制的日志。演练不重建源码工作树，工作树补丁和文件另按[状态保全与效果核验](../local-redeployment-standard-entry-and-offline-recovery.md#状态保全与效果核验)核对。

## 结案归档

默认根为 `~/.cline/kanban/task-closure-preserved-artifacts/`。按[结案记录](../task-closure-outcomes-and-preservation.md)核实完整任务身份与操作 UUID。在当前 shell 导出环境变量 `OPERATION` 设为该身份哈希目录下对应操作目录中 `operation.json` 的绝对路径。核对所属仓库和结案版本，不凭目录时间选取。优先使用修复清单，原清单仅在无修复清单时使用。

以下先把载荷保留权限复制到临时目录。权限参与摘要，普通复制可能因 umask 导致误报。核验无误后，**仅在临时副本**把仓库归属改为新建仓的 Git 目录，以便用归档对象包、原索引和工作文件独立重放。此副本不再具有原始摘要，不能拿去替换正式归档。

```sh
node --import tsx --input-type=module <<'JS'
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fingerprintTaskClosureArchivePayload as fingerprint }
  from "./src/task-closure/task-closure-archive-payload-integrity.ts"
import { restoreSourceGitObjectSnapshot, restoreSourceGitWorkingState,
  assertSourceGitWorkingStateMatchesSnapshot, readSourceGitWorkingStateSnapshot }
  from "./src/independent-task-creation/git-working-state-snapshot.ts"

const { DRILL, OPERATION } = process.env
const op = JSON.parse(readFileSync(OPERATION, "utf8"))
const m = op.archiveRepairManifest ?? op.archiveManifest
assert.equal(m.availability, "verified_recoverable")
assert.ok(m.verifiedAtEpochMs)
assert.equal(dirname(realpathSync(m.archiveDirectory)), dirname(realpathSync(OPERATION)))
const root = join(DRILL, "closure")
mkdirSync(root)
const copy = join(root, "payload"), repo = join(root, "repo")
execFileSync("cp", ["-pR", m.archiveDirectory, copy])
const sum = await fingerprint(copy)
assert.equal(sum.archivePayloadIntegritySha256, m.archivePayloadIntegritySha256)
assert.equal(sum.archivePayloadSizeBytes, m.archivePayloadSizeBytes)
const s = await readSourceGitWorkingStateSnapshot(copy)
assert.equal(s.headCommit, m.headCommit)
assert.equal(s.entries.filter(e => e.kind !== "absent").length, m.preservedFileCount)
mkdirSync(repo)
const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
git("init", "-q")
s.gitCommonDirectory = realpathSync(join(repo, ".git"))
writeFileSync(join(copy, "git-working-state.json"), JSON.stringify(s))
await restoreSourceGitObjectSnapshot(repo, copy)
git("update-ref", "--no-deref", "HEAD", s.headCommit)
git("read-tree", "HEAD")
await restoreSourceGitWorkingState(repo, copy)
await assertSourceGitWorkingStateMatchesSnapshot(repo, copy)
console.log(git("rev-parse", "HEAD"), m.preservedFileCount, sum)
JS
```

恢复位置为 `$DRILL/closure/repo`。核对输出的 HEAD、文件数、载荷 SHA-256 和字节数。末次断言还会逐项比对索引摘要、路径集合、文件类型、内容及权限。旧清单没有摘要时，本流程不能证明完整。

**回填前**停止该任务的 Agent、协作会话、终端和后台写入，确认没有并行清理或重开。核实任务身份与版本、原仓库和工作树归属、目标路径无新增工作。保持所属运行时可用，通过服务端「重开」恢复，由服务端检查归属和冲突。不要手工修改正式清单或覆盖现有工作树。

**边界**标为 `no_task_worktree` 的操作没有工作树载荷。未选入的 ignored 文件、子模块独立状态、归档后的改动和进程内状态无法恢复。独有 HEAD 的持久引用不能替代索引和未提交文件。

## 私有协调仓的 Git 引用

在已配置[私有协调仓](../cross-device-git-sync.md)的项目中执行。先用仓库函数核验私有性和目标一致性，无法核验就停止。示例选择唯一匹配的 `refs/backups/<namespace>/heads/main`。无匹配或多条匹配时，在本机核对命名空间、来源和预期时间，改用选定的完整引用再查。旧备份命名可能不同，勿把上游镜像或当前主线当作备份。

```sh
url=$(node --import tsx --input-type=module -e '
  import { resolveVerifiedCoordinationRemote } from "./src/cross-device-sync/coordination.ts"
  process.stdout.write(await resolveVerifiedCoordinationRemote(process.cwd()))')
test -n "$url"
git ls-remote --exit-code --refs "$url" 'refs/backups/*/heads/main' > "$DRILL/refs"
test "$(wc -l < "$DRILL/refs")" -eq 1
read -r oid ref < "$DRILL/refs"
mkdir "$DRILL/git"
git -C "$DRILL/git" init -q
git -C "$DRILL/git" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head \
  "$url" "${ref}:refs/heads/recovered"
unset url
test "$(git -C "$DRILL/git" rev-parse 'refs/heads/recovered^{commit}')" = "$oid"
git -C "$DRILL/git" -c core.hooksPath=/dev/null checkout -q --detach "$oid"
git -C "$DRILL/git" fsck --full
git -C "$DRILL/git" rev-parse HEAD
```

恢复位置为 `$DRILL/git`。核对打印的 HEAD 与私有清单 `$DRILL/refs` 中的提交号和预期版本。引用在读取期间移动、对象缺失或损坏都应停止。

**回填前**暂停备份、自动同步和目标仓的写入，确认目标设备、仓库、分支、当前提交、分叉与本地未提交内容。先在新分支审阅差异，再按项目流程合入需要的提交。不得强制覆盖活动分支或把私有引用推到公开仓。

**边界**只覆盖备份时选中的引用及其可达 Git 对象。同名引用可能更新，旧值未必保留。未提交文件、未备份引用、外部 LFS 实体、子模块仓和看板状态都不由这份备份保证。

## 清理

记下核验结果，确认 `drill` 仍是本次新建的临时目录。恢复后的部分目录只读，下面的清理步骤只给临时树内的目录补回属主权限，不跟随软链。保留全部备份、回执、归档及远端引用。

```sh
node -e '
  const fs = require("node:fs"), path = require("node:path"), dir = process.env.DRILL
  if (path.dirname(dir) !== fs.realpathSync(require("node:os").tmpdir()) ||
      !/^tmp\.[a-zA-Z0-9]+$/.test(path.basename(dir)) ||
      fs.realpathSync(dir) !== dir || fs.statSync(dir).uid !== process.getuid()) process.exit(1)
  require("node:child_process").execFileSync("find", [dir, "-type", "d", "-exec", "chmod", "u+rwx", "{}", "+"])
  fs.rmSync(dir, { recursive: true })'
```
