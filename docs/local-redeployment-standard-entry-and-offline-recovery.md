# 构建前标准重部署与离线恢复

标准入口消费一次真实部署授权，从候选构建前开始托管。复用已有 producer、八阶段合同、通用 supervisor、恢复循环及一次结果交回。修改或批准实现方案不产生生产部署授权。已登记的[编排卡长期授权](./orchestrated-task-standing-authorization.md)核对通过后，可作为本次部署授权。

## 请求与启动

发起前可用 `kanban user-intent deploy-check` 查看全局未答复清单。发布时会按候选区间强制核对，详见[原话与决定](./user-utterances-and-decision-ledger.md)。升级前已冻结的执行器仍运行旧逻辑，尚未发布的旧执行应停止并用新版重新准备。

已安装的独立 `local-deployment-execution.js` 接受以下数据合同。身份、路径、实际服务 Node 与授权来源均取本次现场；每次新部署分配新 UUID，恢复复用原目录。

```json
{
  "schemaVersion": 1,
  "executionId": "本次新UUID",
  "workspaceId": "注册工作区身份",
  "taskId": "来源卡片身份",
  "originatingTaskWorktreePath": "/所属任务工作树",
  "sourceCheckoutPath": "/已有本地源码checkout",
  "candidateSourceCommit": "完整40位本地commit",
  "sourceValidationEvidenceFilePaths": ["/已绑定上游原件/operation-state.json"],
  "deploymentNodeBinaryPath": "/实际服务Node/bin/node",
  "distributionDirectoryPath": "/已授权目标/dist",
  "runtimeIdentity": {
    "runtimeHomeDirectoryPath": "/实际HOME/.cline/kanban",
    "runtimeHost": "127.0.0.1",
    "runtimePort": 3484
  },
  "serviceLaunch": {
    "command": ["/绑定的canonical服务runner绝对路径"],
    "tmuxSessionName": "已核对的服务session名称"
  },
  "authorization": {
    "sourceReference": "本次真实用户消息来源",
    "userRequestQuote": "本次真实部署授权原话"
  }
}
```

```sh
"$DEPLOYMENT_NODE" "$INSTALLED_DEPLOYMENT_EXECUTOR" redeploy \
  --execution-directory "$EXECUTION_DIRECTORY" --request-file "$REQUEST_FILE"
```

统一入口先持久绑定执行身份、请求和两份工具摘要，再准备与启动。重试复用同一目录、请求和工具。历史执行用原冻结工具的 `start-redeployment` 接续；旧执行器的开始命令仍分为 `prepare-redeployment` 和 `start-redeployment`。

准备只冻结请求、工具摘要和统一命令规格。启动后在私有 checkout 固定 commit、独立安装根与 Web 依赖、复用源码验证证据、显式指定私有生产输出。每个实际命令保存意图、stdout、stderr 和退出事实。请求是数据文件，八阶段脚本与观察器由程序生成。

状态保全使用准备时冻结的执行器。若已安装执行器早于所需的备份范围修复，用包含该修复且已验证的打包执行器准备经授权的新一轮部署。

标准源码验证计划同时包含运行时与 Web 类型检查、各自测试以及源码 lint。可选字段 `sourceValidationEvidenceFilePaths` 只引用已绑定候选的上游回执或原件。部署使用随执行器冻结的验证工具、逐项核对原命令与候选完整树；读不到的原件直接在私有候选补验，已确认的质量失败禁止继续发布。支持的原件入口见[源码验证证据交接](../.codex/skills/cline-kanban-local-deploy/references/source-validation-evidence-reuse.md)。

普通请求统一采用 `full_before_publication`。标准入口、独立准备、恢复执行、版本化发布和原地发布均执行同一门禁。省略验证档位会冻结为完整前验，显式快验或要求协议冒烟代替浏览器验收会被拒绝。历史已切版请求的后台验证仍可收尾。尚未切版的旧快验请求须另起完整前验执行。

根测试优先使用同一候选和环境的可信证据，缺项时由主线列车验证。列车被占用时有界等待并复查收据，等不到结论则暂停。候选不适用列车时由部署补齐全量。类型检查、Web、lint、私有生产构建、实际依赖探针、打包态真实浏览器双层验收和隔离启动冒烟仍在切版前执行。原地发布额外核对主仓依赖锁与原生依赖。可通过 `packagedBrowserAcceptanceEvidenceFilePaths` 提供可信回执。切版前重读原件、核对执行资格、前驱和授权，适用失败或冲突均阻断。见[部署候选列车](./mainline-test-train-and-resource-gated-testing.md#8-部署候选交由列车验证)。

### 改口后的候选核对

标准执行宿主在占用发布恢复预算前检查，冻结执行器在切换指针或原地发布前复核。验证和构建期间仍能登记改口。最终写入前按答复的锁序重读依据和决定，发现变化就重新匹配，直到写入结束才释放锁。版本化部署用实际前一发布单元的源码提交，原地发布用已核对的部署登记。首次部署查候选全部可达历史。此检查也适用于紧急部署。

- 收到未答复提示时请所属卡单独答复。已有代码不用改就答 `not_affected`，只调整做法也属于这种情况。要改代码才答 `adapted`，先答复，再提交修正，换用包含修正的候选。
- 提示中标为已结案的卡由创建它的卡核对后代答，用 `--task-id` 指定已结案卡，在 `--explanation` 中写明是代答。找不到创建卡就问用户。部署卡自己不代答。
- 明确标为原地工作的卡没有独立工作树，免查新提交证明，仍检查依据和答复并照常留痕。工作树被删除或读不到不会自动获得豁免。
- 记录无法核对时按提示修复。确认原执行未发布，用新执行 UUID 重新准备。不要复用已停止执行的目录。
- 仅本人可在目标设备的看板页面发一条完整 JSON 消息，明确放行所列阻塞项。新请求的 `decisionOverrideUtteranceId` 指向该消息。该许可仅覆盖所列改口检查，原有部署授权、撤销、质量及其他检查照常生效。未能读取完整区间或授权来源时必须修复，不能凭口头转述放行。

| 消息字段 | 必填值 |
| --- | --- |
| `action` | `authorize_deployment_decision_override` |
| `instanceId`、`workspaceId`、`taskId` | 本机持久身份、目标项目、执行部署的卡号 |
| `executionId` | 即将准备的单次执行 UUID |
| `previousDeployedSourceCommit`、`candidateSourceCommit` | 实际前驱与候选完整提交号，版本化前驱取准备回执 previousPointer 指向的发布单元封印 sourceCommit，原地前驱取部署登记，首发前驱为 null |
| `blockers` | 逐行照录阻塞项的字符串数组，保持报告顺序，排除首行操作提示 |
| `expiresAtEpochMs` | 失效时间，Unix 毫秒 |

最终核对时在运行时私有目录 `deployment-decision-overrides` 排他写入消费记录。候选、前驱、阻塞项或执行变化必须重新授权。消费后即使切版中断也不重复使用。

### 一次性人工紧急授权

只有候选直接修复全验流程故障，或用户明确认定其他紧急故障时，才允许推迟根全量。先确定执行 UUID。本人在目标设备的看板页面发送单条完整 JSON 消息，填写下列字段。不得在普通自动跟进中使用，授权原话只保留在私有记录中。

| 字段 | 含义 |
| --- | --- |
| `action` | 固定为 `authorize_emergency_deployment` |
| `instanceId`、`workspaceId`、`taskId` | 目标设备的持久实例 ID、项目和任务 |
| `executionId`、`candidateSourceCommit` | 单次执行 UUID 与完整候选提交 |
| `category`、`reason` | `repairs_full_validation` 或 `user_declared_emergency`，另填具体故障原因 |
| `missingChecks` | 仅允许 `["runtime-tests"]` |
| `expiresAtEpochMs` | 授权截止时间，Unix 毫秒 |

部署请求额外填写 `emergencyAuthorizationUtteranceId` 指向该条完整浏览器原话 ID，并绑定可接续任务会话。准备与切版时重新查证本人原话、撤销、有效期及全部身份。切版前独占消费授权，消费后即使中断也不允许再次使用。仅当原执行的指针代际或原地发布命令意图与实际产物共同证明已完成切版，才可继续收尾。授权延后的根测试已有失败或在途时，不阻断此次紧急切版，原始失败仍须留档复核。仍需通过可执行的核心和专项测试、生产包浏览器验收、依赖、备份及会话连续性检查。发布前冻结完整验证意图，发布后自动补验。通过 `deployment analyze` 查看 `operationalProgress.backgroundValidation`，失败须跟进并按需回退。补验前不得把已部署事实当作严格绿证。

`kanban deployment analyze --execution-directory <持久目录>` 可在准备完成后读取执行身份。启动后沿同一目录呈现源码复用／补跑数、会话阻塞、最近核验时间、重查条件和备份检查点。

## 已显式撤销的完整前验失败

原执行在 `candidate_bootstrap` 实跑运行时或 Web 的类型检查、测试或源码 lint，确认质量失败后又被显式取消时，保留原执行目录、监督原件和撤销回执。旧卡可以结案。取消本身不解除目标阻塞，旧执行及其授权下的 repair 不能接续。仅有 Stop、引用外部失败、进程退出不明、已经进入发布或证明缺失时均不适用。

1. 另行核对新任务的部署授权、用户决定、候选范围及会话保护。新请求使用新 UUID、新持久目录和当前主会话的任务与工作树。授权原话按实际依据填写，`authorization.sourceReference` 须能追溯本次授权，不能沿用旧来源。长期登记适用时保留登记与原话出处并附本次核对记录。执行器核验来源、归属和持久 Stop，发起方负责确认授权确实覆盖本次动作。中断不可保留的会话须独立授权，不能照搬旧许可。新目录会保留旧授权来源的摘要，后补会话中断许可时也会核对。远端交回另行核对授权。
2. 固定同仓同目标的严格后继，源码树必须变化。启用 Remote-first 时先确认远端 main 已接受该提交。原失败之后，本机完整列车须已在该候选上通过，且能核验原失败项的同环境收据和日志。列车记录必须绑定这次修复提交。若落地时改写了提交编号，只有列车明确复用且检查范围的内容指纹与环境一致的收据才可采信。更新的失败或损坏仍会阻断。仅更新水位、单项重跑或更换执行编号都不够。若原问题只在部署构建目录环境触发，还要在隔离检出设置指向私有输出的 `KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY` 补验对应回归，普通列车收据不证明该环境变量下的行为。
3. 使用标准请求，显式填 `"sourceValidationProfile": "full_before_publication"`，不填 `previousDeploymentExecution`，不用 repair 参数。默认从 `sourceCheckoutPath` 查证。若主仓已有 `dist/cli.js` 或 HEAD 不匹配，可填 `recoveryEvidenceCheckoutPath`，指向同 Git common-dir、HEAD 为修复提交、依赖与列车匹配且没有打包产物的干净工作树。该目录须在申请预算前可用，保留到准备结束。取证时只读该目录，实际构建仍在新执行的私有检出完成。准备结束后即使回收了取证树，重入或另走原授权下的 repair 仍保留冻结请求中的规范路径。
4. 在独立目录隔离根及 Web 输出，构建并用打包隔离回归验证包含恢复逻辑的版本。保留同一构建的 `local-deployment-execution.js` 和 `local-redeployment-source-validation-preparer.mjs`。无需先在受阻目标安装新版。获准后从新任务主会话使用实际服务 Node 运行下列命令。

```sh
"$DEPLOYMENT_NODE" "$VERIFIED_DIST/local-deployment-execution.js" redeploy \
  --execution-directory "$NEW_EXECUTION_DIRECTORY" --request-file "$NEW_REQUEST_FILE"
```

观察通过只允许申请一次准备。锁内复核最近失败和原件，派发即消费。准备成功才清除此阶段阻塞，若新检查失败则以新失败继续阻塞。通过 `deployment analyze` 查看新目录的进展。遇到缺证或派发后中断时保留现场，不手改预算、不覆盖旧冻结工具或撤销记录。构建、保全、会话交接及发布检查照常执行。

## 自动跟进在完整列车根测试失败后，由另一任务独立部署

当本机最近一次自动跟进已记录为 `execution_failed`，且只有根测试一项带收据失败时，可由另一张卡在新授权下部署公开主线上的修复后继。先核对本人原话明确涵盖本次部署。通过 `user-intent search` 取得本卡主会话在失败之后的人工建卡或页面输入原文，将其 utteranceId 和完整原话分别填入授权来源和引文。执行器核对原话来源、任务与会话代际。授权范围仍须由发起方人工核实。

使用完整前验和新的执行目录，必要时提供干净的 `recoveryEvidenceCheckoutPath`，不填前序执行或修复参数。旧执行须已退出且未发布，自动跟进的目标、前驱、任务及授权摘要须吻合。已有修复预约、执行限制、非显式取消的撤销或缺少退出证据均阻断。原失败和新成功分别核对各自环境、提交与收据，后继须有失败之后通过的本机完整列车。准备时及预算锁内均复核，只准重新准备一次。其他类型的失败仍走原修复流程。

## 自动跟进等待列车超时

完整前验一直没有取得列车时，候选准备会记为未分类失败。先核实另一次独立部署已有本人授权、原自动跟进从未切版、原请求所有列车尝试均为 `already_running`。只在要以已验证的主线后继接替旧等待时，先用 `task command-execution cancel` 指定原任务与命令 ID，等待监督器联动取消部署。先用 `cancel-redeployment` 会缺少独立的命令撤销依据。保留原预算、冻结材料与原件。

后继使用新的执行目录、原目标实例和完整前验。用新任务主会话中超时后的本人输入原文及其 utteranceId 绑定授权。只在明确取消占用等待的情形，允许同代主会话中经原话索引识别、无粘贴、组合或程序片段标记的本人终端输入。已失败的质量检查仍沿用上节要求。

新执行器在准备和消费前重验自动跟进来源、未发布状态、命令与部署双重显式撤销、监督器及进程退出、前驱和后继关系、同环境后继完整列车收据与当前归属。普通暂停、Stop、已有失败结论或缺证均不能据此放行。证据只消费一次。后继列车可先启动，但必须在等待超时后完整通过。旧版离线执行器覆盖撤销原件、监督进程重启后末次派发无退出证明等情况仍保持阻塞。

### 自动跟进任务被停止并永久删除后独立部署

如果旧自动跟进只遇到上述列车占用，整卡停止后又被永久删除，先核对跟进状态为 `missing`。仅移入回收站、跨实例迁出、任务号已复用或删除记录不可读时均不能接替。旧任务及命令保持停止，原冻结材料、撤销记录和预算原样保留。

这个入口要求原请求仍是最近一次跟进、原源码检出仍可查证，且命令首次撤销原件为整卡停止、部署首次撤销原件为显式取消。如果后续派发已经覆盖原请求、旧源码目录已随任务清理、仅取消了命令或只记录了会话停用，则保持阻塞，不补写历史证明。

在另一张卡的主会话取得删除后本人对本次独立部署的明确授权，逐字核实目标、候选和影响。用新 UUID 和新目录按上节准备完整前验请求，绑定新原话及其 utteranceId。不要传前序或修复参数。执行器向原实例核对同一代任务的永久删除记录，并复查整卡 Stop、部署撤销、末次派发退出和未发布证据。只有同环境完整验证通过的主线后继才可申请一次准备，预算锁内须再次核实。会话中断许可独立核验。

## 列车冲突拒绝与发布预算

普通部署在开始候选准备和预留发布预算之前分别核对同一候选的本机及跨设备列车记录。验证仍在运行、有未复核的失败或无法核清时，结束本次执行。切版前仍复查，自动跟进在三个检查点均须满足严格证明。紧急授权沿用既有条件。

切版前才发现冲突时，执行器核对原命令退出、失败原文和未写入证据。确证本次没有提升产物、切换指针、重启或登记后，释放本次预留。原件缺失或执行状态不明时保留阻塞。

旧版原地发布留下的同类阻塞可由同目标的新执行恢复。保留失败原件和现网成功执行的私有产物。先核实其他等待者已退出或经授权取消，避免唤醒旧版执行器再次占用预算。在原有授权范围内，从有效的当前任务主会话用新版打包执行器、新 UUID 和新目录发起完整前验。原件没有进程代际，旧 PID 仍被占用或无法核验时保留阻塞。原失败与新请求须指向相同的现网登记，锁内复核后证据只能消费一次。解除预算不要求旧环境复绿。旧候选重试仍受列车检查，其他设备的绿灯不能抵消失败。新候选按自身记录检查。不要手工修改预算。

### 完整前验仅引用旧根测试失败

列车通过与可复用收据分别核对。根测试使用隔离后的子进程环境，签发、复用与最终核验均保留真实测试开关。切勿删除失败收据。

若准备阶段的完整前验只复用两项类型检查并引用旧列车根测试红灯，核对命令、报告、冻结请求及零次执行原件。在同一提交、同一环境完成新的完整列车，确认其根测试实跑并签发更新的通过收据。需要跳过根测试旧通过收据的复用时，用 `npm run train:run -- --target-commit <完整 SHA> --rerun-root-tests`。此参数仍要求完成整趟列车。主仓安装已变化时可另传 `--deployment-candidate-checkout <原执行的候选检出目录>`。复验仅接受同一仓库主线上的同一提交，创建独立测试工作树，沿用候选安装。较旧的候选只更新其验证环境中的租约结论，不回退新水位。原执行保持未撤销且尚未发布，使用已验证的恢复执行器、新的执行目录和 UUID，按同一任务、授权、版本及运行目标重新准备完整前验，使用 `previousDeploymentExecution` 绑定原执行身份和目录。只接受首次完整前验的上述拒绝，完整列车的新根测试须晚于拒绝。既有红灯仍有效、新的同项实跑失败、改动目标、缺失原件或已接续的执行均不能据此解锁。仍须正常完成独立前验、构建、保全和发布检查。

## 发布前驱登记已变化

执行器在预留发布预算前核对登记 ID 和源提交，切版前再次核对。前驱过期且未发布时，保留原件并终止本执行。看到 `human_decision_required` 时先用 `deployment analyze --execution-directory` 核对失败原因、当前登记、线上产物和授权。若确属前驱过期，确认新候选和本次部署授权后，用包含此修复的打包执行器、新 UUID 和新持久目录发起标准 `redeploy`。不要重试原执行或走质量修复接续。其他身份冲突须按原件查明具体原因。

历史原地发布可能仍占用目标预算。保留旧失败原件和当前成功登记的私有分发目录，核实其他等待者已退出或经授权取消，再从有效的当前主会话发起一次完整前验。否则旧冻结执行器在预算恢复后可能被唤醒，用已过期的前驱再次占住目标。执行器核对末次失败的命令、错误、冻结请求和执行记录，排除任何提升、重启或登记痕迹，校验当前成功执行、实际文件和新执行归属，在预算锁内复核后只消费一次。缺证时保留阻断。是否通过 `previousDeploymentExecution` 复用检查与恢复资格分开判断，不能替换旧冻结工具或编辑预算。

## 授权仍有效时的部署分支修复

已授权 local deploy 默认覆盖范围内的兼容修复与必要本地提交。质量失败仍交回原 Agent：读取真实报告，在 `deployment-repair/<taskId>-<来源执行短ID>` 分支修复、审阅并提交，然后准备新的固定候选。新请求复制原冻结请求，仅更改 `executionId` 与 `candidateSourceCommit`；服务目标、启动入口、运行目录和原部署授权继续保留。

```sh
"$DEPLOYMENT_NODE" "$INSTALLED_DEPLOYMENT_EXECUTOR" prepare-redeployment \
  --execution-directory "$REPAIRED_EXECUTION_DIRECTORY" --request-file "$REPAIRED_REQUEST_FILE" \
  --repair-of-execution-directory "$FAILED_EXECUTION_DIRECTORY" \
  --deployment-branch "$DEPLOYMENT_REPAIR_BRANCH"
"$DEPLOYMENT_NODE" "$INSTALLED_DEPLOYMENT_EXECUTOR" start-redeployment \
  --execution-directory "$REPAIRED_EXECUTION_DIRECTORY"
```

入口核验真实质量失败报告、任务 incarnation、原工作树实体、当前所属会话和 Stop；会话正常重启不抹去历史授权，当前代际仍重新核验。分支必须属于本任务、指向所报完整 SHA，且提交是失败候选的后代并实际改变源码树。准备不会发布或启动部署。

若完整前验列车在正式源码报告生成前确认质量失败，保留原执行、私有检出、目标预算、失败收据与日志。修复入口会核对阶段错误、业务结果、列车运行号、仓库、候选树和环境，将失败证据摘要绑定到修复记录，恢复时复核。已签发的失败收据必须逐张核验。未签发收据时只认隔离构建或测试安全策略的明确失败。环境阻塞或收尾漂移不能单独取得资格，也不抵消已核实的质量失败。缺失已登记的失败收据仍会阻断。重复准备同一修复执行沿用预约原件，实际恢复仍核对当前目标预算。仅在正式报告不存在时走这条路径，损坏的报告仍会阻断。该证据只允许修复后的新树重新准备和验证，不能代替通过证明。

源码验证已经通过、报告为 `passed` 或 `inspection_complete` 时，只有失败原目录里记录了后续阶段的 `LocalRedeploymentQualityFailure`，并且业务结果仍是 `quality_validation_failed`，才接受同一接续。它只解锁该阶段的共享预算，阶段检查会在新候选上重跑。`LocalRedeploymentIdentityMismatch` 保持人工判断，阶段状态是 `human_decision_required`，不进入修复接续，也不按机器缺证重试。

`deployment-repair-continuation.json` 关联新旧执行、根执行、分支、失败报告摘要和候选；根目录的 `deployment-repair-continuations/` 保存持久预算。同一原授权最多三次修复候选，重复准备不增加次数，新目录和新分支不重置预算。原失败和验证原件继续保留；新树重新消费既有验证工具，仅复用实际匹配的证据。不覆盖失败、不跳过检查，不把既有生产缺陷误写成验证通过。

旧 runtime 只因 strict schema 不认识 `postProcessExitCleanupCommand` 而明确拒绝在线登记时，入口保存拒绝回执及待补清理命令，仅省略该可选字段，以同一幂等键和完整 owner 重试一次。其它拒绝、网络超时或结果未知继续依据原受理事实处理。原冻结规格保留。对同一已完成执行再次调用 `start-redeployment` 时，可凭原监督者退出确认接续兼容清理；已登记部署的失败备注用同一评论 ID 补做。

已知同任务、同目标的前序执行时，在标准准备请求使用可选的 `previousDeploymentExecution`，同时填写 `executionId` 和规范的绝对 `executionDirectory`。入口通过冻结请求核对来源身份、任务和目标，来源目录继续持有原冻结执行器、失败原件和产物。既有 `sourceValidationEvidenceFilePaths` 继续接受明确选择的上游验证原件。

若快速检查通过后、构建开始前因同一候选的列车全量失败而停止，先保留失败原件和私有候选。查明原因后，在同一仓库、完整提交和验证环境重新运行列车。复验必须在原失败结束后开始并通过，之后的失败或损坏证据仍会阻断。只有同平台 main 列车的完整成功记录明确指向这份收据，且提交、树和环境全部匹配，才算复验通过。查历史运行原件，后续水位推进不影响这份证明。手工绿灯本身或仅跑部分列车阶段都不能解锁。若复用的验证与失败时间重叠，须重新执行完整测试再由列车核实。

使用已验证且包含恢复逻辑的打包执行器发起新的标准部署，显式用 `previousDeploymentExecution` 绑定原失败。此时快速检查已通过，不走源码失败的 `--repair-of-execution-directory`。新请求只可改变执行编号、前序关联、候选提交与源码验证证据路径。核对原授权、会话资格、任务代际、工作树、部署目标、原始报告与收据后，同一提交或其后继可获得一次重新准备的机会，部署检查仍须通过。派发即占用这次机会。若重试登记后断电且缺少本次结果，保留现场核实派发和命令原件，不能用更晚的绿灯跳过这次执行、手工清预算或替换冻结工具。

旧入口从主仓加载依赖时，根 `package-lock.json` 仍须与候选逐字节一致。npm 增量安装与干净安装的隐藏锁可在两种情况下不同。第一种是同一个锁定包的 `peer` 标记不同，第二种是仅一侧安装了根锁中同时标为开发依赖和可选依赖的工具。两者都须核对路径、版本、来源和完整性。运行时可选包缺失仍会阻断。实际服务 Node 的依赖探针和打包验收照常执行，探针前后重新核对两边原始摘要。

若旧执行在 `candidate_preparation` 因上述安装依赖不符交回人工判断，保留原件。经核实并获得部署授权后，使用已验证且包含修复的打包执行器发起新的标准快速部署，显式绑定该前序执行。只有同任务代际、同一工作树及目标，旧命令、错误与阶段记录吻合，尚未发布，且实际依赖已满足当前候选要求，才可申请一次重试。未通过时继续保留阻断。禁止编辑隐藏锁、手动清空共享预算或改写旧冻结执行器。

旧外部执行缺少任务代际或工作树实体证据时，前序成果归属保持待证，复用观察记录 `previous_execution_ownership_unverified`，当前执行继续独立验证、构建和保全。已证实的代际、路径或目标冲突仍触发身份门禁。

前序源码验证按完整树与实际文件、仓库、命令覆盖、环境、Node、依赖和独立监督者的原始退出记录逐项复用。原始日志摘要有差异时重新执行对应检查，报告保留拒用原因。构建单独核对包含源码、Node、npm、依赖和构建环境的输入摘要，通过原构建与 ABI 原件和完整分发清单核验后复制到当前私有候选，再用当前依赖执行 ABI 检查。缺少新版输入回执时构建当前私有候选。匹配的旧回执对应的产物被改写时报告身份冲突。

## 归属与恢复

在线且有可信来源会话时经 `task command-execution` 登记。离线只调用通用独立 supervisor primitive，不伪造所属执行索引。通用恢复循环发现待接回请求，校验真实 task/session/worktree、材料摘要和原生进程后登记；存活执行与已完成结果均不重发命令。没有会话绑定的外部调用只提供持久结果。

新部署登记 `ownerSessionInterruptPolicy: "preserve_execution"`。当前回合打断时后台部署继续，明确取消部署或停止整个任务仍会撤销执行。会话换代仍按当前归属门禁核验。

用户已明确允许中断无法跨重启保留的会话时，准备请求可包含 `nonPreservableSessionInterruptionAuthorization`，字段为原始 `sourceReference` 和 `userRequestQuote`。等待期间获得这项授权时，可对理解该协议的冻结执行器使用 `authorize-redeployment-session-interruption --execution-directory <同一执行> --authorization-file <授权 JSON>`。该命令只保存绑定原请求摘要的授权，监督进程复查现场后接续。

授权解除的范围仅为已识别为无法保留的会话。实例身份或独立 PTY 的接管证据有缺口时仍等待补证。正式重启只在当前 runtime 的在线诊断 `acceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions` 为 true 时，才通过专用 RPC 提交预检代际和会话清单。旧服务即使报告 `enforcesAuthorizedUnretainableSessionHandoverBinding` 也不识别该 RPC；若在诊断和调用之间换回旧服务，请求失败并保留原件，禁止回退布尔中断。旧服务仍有无法保留的会话时，只读等待这些会话退出；这些会话已经退出后使用默认受保护交接。接收实例在代际已变或有会话不在授权清单内时拒绝重启。若发起部署的会话也在该批次，只有目标代际的原生交接回执同时确认 `handover_restart_started`、同一进程号和启动时刻，以及已执行该绑定且接收时的实际中断清单包含发起会话，再由本执行核验新实例接受候选后，才允许不依赖原会话代际完成后续步骤。候选被另一代加载、请求被拒绝或未送达，都不能单独放宽归属门禁。任务实体、工作树归属和持久 Stop 继续核验。

重复启动同目录只接续原执行；已完成或取消不重跑。原生退出或真实 boot 变化后，外部调用者也可用相同入口在持久语义预算内恢复。机器等待使用原 `machine_evidence_pending` 合同与等价证据。首次复查已经具备阶段恢复证据时也能接续，阶段预算仍按语义指纹去重，跨重启保持。明确取消使用 `cancel-redeployment`；原 session 的持久 Stop 在启动、接回和后续动作前仍有效。

在线受理须原子核对准备时冻结的任务、主会话、native/runtime-session 代际与工作树实体。已登记执行的监督者确证退出且实例离线时，同一入口接续原登记身份。离线监督者在 worker 等待机器证据后继续观察，只在持久语义预算允许且原归属与 Stop 门禁仍通过时恢复派发；实例恢复后接回同一监督者。

在线登记超时后保留原 runtime 进程代际和 boot 意图。暂时不监听不等于原执行者已退出；身份不可读时等待补证。只有确证原进程退出或 boot 改变，并重新检查持久所属索引仍无受理，才允许转入独立执行。

v2 manifest 在候选完成后固定产物摘要。`runtimeStartingState` 区分 `verified_online` 与 `verified_offline`；离线 `runtimeBefore=null` 并引用原生无监听、连接拒绝与 boot 原件。HTTP 超时保留 unknown，不填虚拟 PID。此前的构建也已由同一所属执行托管。

`deployment record --execution-directory` 按冻结 manifest 的 `workspaceId` 定位已注册项目，私有 `sourceCheckoutPath` 用于候选与提交核验。显式项目参数须匹配冻结归属。运行验收已持久接受后，监督进程只恢复同一 `executionId` 的登记。已存在组或回执可参与补证；回执中断时用持久组恢复已知字段。清理、备注和结果通知分别记录。旧入口仍按显式项目或源码路径解析。

## 状态保全与效果核验

私有检出后、安装依赖和构建前执行会话预检，保存初次观察及最新结果。私有候选准备继续进行；状态保全启动前须通过当前会话门禁。发布和停止旧进程前再次核验当前代际。

会话门禁解除时，就绪证据绑定实际核验的 runtime PID 与启动时刻。同一代际的同一份证据只消费一次。下一代即使复用了 PID，重新取得的就绪证据也可派发一次。发布、重启与登记仍各自核验实际效果。

保全配置、SQLite online backup、一致性工作区快照、任务映射、Git binary/full-index 补丁以及真实 staged/unstaged/untracked 内容。Git 只读查询不取 optional locks。逐项目缓存成功核验，快照指纹变化只使相关结果失效；API 超时或不可达时，使用 `loadPersistedWorkspaceStateById` 读取一致性持久快照。前后变化保存在 `state-preservation-comparison.json`，并行改动不自动归因于部署丢失。

`engineering-workspace-replication` 及已知的历史任务交接工件根原地保留；瞬态写锁与心跳探测（`filesystem-kernel-write-locks`、`task-closure-volume-write-locks`、`task-lifecycle-operation-locks`、`runtime-process-instance-heartbeats`、`darwin-owned-process-native-probes`）、不参与运行时决策的纯观测诊断日志（`diagnostic-event-journals`、`runtime-process-logs`、`task-session-start-diagnostics`、`task-incident-event-archive`）、已归档实验数据（`native-agent-fork-prompt-cache-measurements`）及历史遗留测试目录（`isolated-test-pty-lifetime-records`，新测试默认写入 `~/.cline/kanban-test-ephemeral/`）同样原地保留，不在部署前复制或哈希。日常减量模式从注册项目、来源工作树、发起人路径以及在办任务和活会话定向核验，无需枚举全仓 Git 工作树；未跟踪文件由 `git ls-files --others --exclude-standard -z` 自动跳过 `.gitignore` 覆盖路径，工作树保全采用单遍流式拷贝与哈希，并在回执的 `largeUntrackedFiles` 暴露超过 10 MB 的未忽略未跟踪文件。工作树回执用 `inspectedUnboundWorktrees` 呈现范围，发布后沿用发布前的范围与路径绑定。权威工作区快照、SQLite 和运行配置沿用原保全。

发布前先核验绑定工作树，再开始大规模运行目录备份。在办卡的标准 linked worktree 若原登记仓库整个路径缺失，且原 `.git` 普通文件明确指向该仓的工作树管理目录，只有运行时和本机进程证据均未发现写入者时才使用普通文件快照。原工作树及 `.git` 保留原位，回执独立保存内容、文件实体和指针指纹。发布前同时复核源与副本，启动后复核源。Git 父仓或文件实体变化、活会话或证据不明均保持门禁。活写入者和诊断暂不可读均登记为可复核的写入门禁。实例离线时如无法证明独立 PTY host 的归属，等权威诊断恢复后再接续该工作树的保全。

旧冻结执行器的此类保全故障须保留原退出与失败原件。显式撤销旧执行并绑定为新请求的 `previousDeploymentExecution` 后，新执行器只在旧失败确证为同一失联 Git 父仓、未派发发布或重启，且新条件已核实时，才用稳定语义证据申请一次原保全阶段预算。已核验的旧备份按通常的源和副本指纹合同复用。

运行目录备份排除执行目录本身和包含它的目录。单项失败时继续保全独立项，保留待补原因及已成功项。备份引擎以文件级清单（`manifestVersion: 2`）为核心：普通文件单遍流式读取并同步计算 SHA-256 与落盘，小文件或无亚毫秒精度的粗时钟文件在 2 秒 racy 窗口内追加源端复核；大于 64 KB 且距上次捕获超过 2 秒（racy-clean）的稳定文件通过 6 元组 `(dev, ino, size, mtimeNs, ctimeNs, mode)` 免重读核验（racy 复验确认稳定后同步刷新捕获时间戳），冷副本复验 TTL 默认 7 天，小于等于 64 KB 或 2 秒窗口内的文件始终重算内容摘要。完全未变条目在核验副本目录结构、权限与无多余残留后沿用整条目指针复用；部分变更目录仅重采变更或损坏的单文件，未变子文件优先使用 CoW 零拷贝（macOS APFS 大文件经 `/bin/cp -c -P -p` 调用 `clonefile`，Linux 经 `COPYFILE_FICLONE_FORCE`）组装自包含目录，不支持 CoW 时回落普通复制并执行文件级 `fsync` 且如实计入 `copiedBytes`，同时保留首份历史原件与受损原件不被覆盖。阶段恢复预算绑定当前阶段的语义机器证据；会话自然结束、文件恢复可读或 API 恢复可自动解锁。

首次登记但尚未初始化的工作区只保全原有索引及磁盘条目。已观察到目录消失、已有快照或检查点的工作区缺失状态时保留待补项。旧版仅含 `sessions.json` 与无提交 ID 的 `meta.json` 时保全原始字节。

活动目录备份按普通文件逐项核验、SQLite 在线快照保全，不承诺整个目录的全局同一时点快照。SQLite 在线备份前后独立核验源库与 WAL 状态，备份期间发生并发写入的数据库副本标记为不可复用，防止新源摘要绑定旧副本；已核验普通文件随后更新不使整目录副本作废，复制期间普通文件不一致仍拒绝。回执保留源目录前后指纹、并发变化事实及成功捕获的逐文件清单，发生变化的目录不作为整条目指针复用对象，但后续部署仍可对其未变子文件进行文件级 CoW 复用。

备份 worker 报告读取、复制与 SQLite 页面进展。进展中断时，已绑定的父进程结束该 worker，保存原生退出原件。接续验证目标、阶段、命令与尝试身份，才允许按已完成检查点的内容领取恢复预算。除 `previousDeploymentExecution` 显式绑定的前序链外，位于 `runtimeHome` 之外的标准执行目录会在备份成功后按 `(canonicalRuntimeHome, runtimeHost, runtimePort)` 分桶原子刷新目标级最近已核验备份基线（`<executionsParent>/.target-verified-backup-baselines/<sha256>.json`，保留多条近期记录）；后续跨任务日常部署读取该基线并经同等归属、目标一致与进程终结门禁核验后自动增量复用，最新记录未终结时自动回退到上一条已终结的健康基线。会话门禁解除后重新核对备份，由原发布与停止门禁再次核验现场。

可使用独立只读子命令 `verify-backup --execution-directory <目录> [--drill-restore-directory <隔离目录>]` 校验备份回执与全部检查点/目录树完整性（含拥有者边界、无符号链接逃逸、目录与文件权限、无清单外多余残留、全部文件 SHA-256 及在隔离临时副本上执行的无副作用 SQLite `PRAGMA quick_check`）；提供 `--drill-restore-directory` 时会在隔离目录重组完整运行目录并经 `readRegisteredWorkspaceIdsForRawSnapshot` / `readRegisteredWorkspaceRawSnapshot` 核验所有已登记工作区可完整加载（绝不触碰真实运行目录）。

部署成功且完整验证通过后，系统会自动清理 `candidate-source-checkout` 内可重建的依赖目录（`node_modules`、`web-ui/node_modules`、`packages/desktop/node_modules`，保留 `dist/`、`scripts/` 及全部审计原件），并写入 `post-success-candidate-node-modules-cleanup.json`：`fast_then_background` 仅在后台完整验证达到 `passed` 终态后触发（`superseded`/失败/不确定时均不自动清理，且支持 worker 重入补清），`full_before_publication` 在进程退出确认后的 `cleanup-redeployment-failed-attempts` 触发；人工关闭 `automaticCleanupEnabled` 或发现符号链接/越界路径时拒绝删除。也可通过 `cleanup-candidate-node-modules --execution-directory <目录>` 手动触发同套门禁。针对历史执行目录累计占用，`prune-executions --executions-root <目录> [--keep-recent-succeeded N] [--keep-recent-failed N] [--min-age-hours H]` 只读估算目录内的回收范围。预览保护已发现的线上部署、目标备份基线、备份拥有者链、修复接续、恢复原件、未终结及人工保留的执行。执行请求可以通过绝对路径引用另一根目录下的前序，因此单根目录预览无法证明候选目录没有外部引用。跨执行根目录的引用覆盖待证时，`--apply` 返回明确的阻断结果，保留原执行目录、候选工作树登记和现有 `.prune-trash-*` 目录。

`workspaces/<workspaceId>/task-command-executions/` 的持久执行原件按产物目录原地保留，并在备份回执中列明，避免监督进度和原子写临时文件使备份自阻塞；同级 `task-command-executions.json` 索引及其他工作区状态仍备份。

已登记工作区各自持有备份检查点。日志存在时保存经过工作区身份、提交 ID 和原始正文校验的完整日志字节。日志正常退场时，在前后文件身份围栏内读取 `board.json`、`sessions.json` 与 `meta.json`，将同次捕获的三个原件一起保全。旧盘记录以实际原始投影为准，缺少必需文件或发现损坏时保留失败并继续独立项。历史日志身份未捕获时，后续一致投影只证明当前可保全。备份读取保持只读。

保全进度保存活动资源、待补资源、观察时间和复用计数。回执记录扫描、内容哈希（分源/副本）、复制、文件级复用/CoW 克隆/免读元数据核验/损坏自愈计数、总耗时以及按体积和文件数排序的 `largestEntries`（Top 10）。工作树保全按规范路径去重，保留索引、工作树、未跟踪文件和符号链接的原有语义。

`deployment analyze` 同时显示执行自己的失败原件、目标级共享预算及其最近尝试身份。实时监听和已接受的效果各有来源和采样时间。预计重查使用已核验监督者保存的时间，旧记录或尚未取得调度证据时为 `null`。


`codex-configuration-writer-bindings-and-sync/` 是退役的 Codex 配置写入器历史目录，本地部署整棵目录原地保留并在备份回执中列明。`codex-conversation-storage-home/` 的原生会话与核心 SQLite（`state_5`、`thread_history_1`、`memories_1`、`goals_1`、`queue_1` 等）仍按运行状态保全，可重建目录缓存、内部滚动日志库（`logs_*.sqlite`）与 `models_cache.json` 原地跳过。

发布、重启和登记结果未知时先核验原生效果。v2 可显式声明 `idempotentEffectRecoveryCommand`，只补齐同一清单、同一启动或同一登记；v1 不获得该恢复资格。副作用动作之后立即重查效果，不沿用先前失败探测的冷却状态。发布同时验证 CLI 链接，重启验证进程启动时实际载入的入口摘要。

发布完成后，实际服务 Node 旁的 `kanban` 链接已经指向已核验且可执行的入口时直接复用。已发布入口丢失执行权限时从候选恢复。链接缺失、错指或成环时沿用 `npm link` 修复，并使用相同规则重验。npm 拒绝覆盖外部同名链接时保留原错误。

构建期间运行实例代际变化时，重新核对当前代际实际载入的产物；仍为旧产物的实例重新通过连续性门禁后交接，已经载入候选的实例只核验效果。重启效果核验成功前补齐绑定的接受快照，后续会话正常回收不覆盖此前已核实的历史接受原件。

锁协议改变时仍消费既有迁移 producer 的真实退休写入者清单与预检；放在本执行目录的 `filesystem-lock-protocol-retiring-writer-inventory.json` 绑定候选与 runtime home。缺件保存机器等待条件，不捏造 admission-closed，不强杀旧写入者。

离线启动由仍存活的执行者调用绑定 canonical runner，继续使用服务原有单实例锁。原 tmux pane 和日志保留，新建窗口；已有活启动 pane 时只等待，避免重复派发。runtime 不依赖自己已经停止的恢复循环启动自己。主机重启后由已有服务或再次调用恢复入口接续，不承诺没有任何执行宿主时凭空自启。

## macOS 启动与登录钥匙串

SSH 部署、切版和重启沿用已有的归属和连续性检查。如果离线恢复时还没有看板专用的 tmux 服务，建议先从已登录的桌面终端建立它，再按原流程使用绑定 runner，避免新服务继承 SSH 环境。无需更换 tmux 或停止旧会话来取得特定会话类型。即使从桌面终端新建 tmux，pane 中的 `launchctl managername` 也可能显示 `Background`，此时登录仍可用。`Aqua` 同样不能证明应用已登录。

设置页「终端 agent 可靠性」分别展示运行时与各代 PTY 宿主的会话类型。以下命令只显示各进程的检测结果、宿主 PID 和固定提示。

```sh
kanban diagnostics agent-session-pty-hosts --json | jq '{
  runtime: .macOSLoginSession,
  hosts: [.generations[].hostStatus | select(.) | {pid: .hostProcessId, session: .macOSLoginSession}],
  warnings: .macOSLoginSessionWarnings
}'
```

- 只有 `interaction_not_allowed` 表示系统明确拒绝登录钥匙串交互，才会警告。看板仍可启动、部署、重启和派生 agent。
- `settings_readable` 表示能读取钥匙串设置。`unknown` 或缺少字段可能来自超时、旧版进程或隔离环境。它们都不会触发警告。探测不读取条目、不解锁、不改登录配置。
- 确认登录是否可用，要在**实际受影响的 agent 会话里**核对对应应用。以 [GitHub CLI](https://cli.github.com/manual/gh_auth_status) 为例，以下命令禁用自动刷新，只报告当前登录检查结果。旧版若不支持 `--no-refresh`，应保留未确认结论。不要加 `--json`，该模式下认证失败也可能返回成功退出码。检查失败还可能与网络等因素有关。

```sh
if gh auth status --no-refresh --active --hostname github.com >/dev/null 2>&1; then
  echo "当前会话的 GitHub 登录检查通过"
else
  echo "未能确认当前会话的 GitHub 登录"
fi
```

热交接会保留已有宿主。遇到告警时先对照新旧宿主及桌面终端的应用检查结果，避免把运行时的状态套用到旧会话。需要重建时等相关会话自然结束，在获准的维护窗口从桌面终端启动看板专用 tmux 服务，复查新会话。日常探活不检查钥匙串。正常检测结果最多缓存 30 秒，异常可在 2 秒后重新查询。需要复查时重新打开设置页或再次运行诊断命令。

## 历史接受与 Agent 交回

原件保存到 runtime home 的 `hosted-session-runtime-adoption-acceptance-receipts/`，绑定接受事件、runtime 实例、实际入口摘要、session incarnation、native ID、host key 和进程创建时刻。部署再关联本次重启意图、候选及产物。后续正常回收不抹掉历史接受；当前状态、下一动作资格与自然 I/O 另行呈现。缺少自然活动时仍为 unknown。

普通阶段和机器等待不生成 Agent 结果。正常成功通过既有逻辑结果去重交回一次轻量终审；真实质量失败交回 Agent 修复。完整费用与真实停机时长没有原生遥测时保持未知。

## 兼容与验证

旧 v1 manifest 与冻结工具不迁移、不重放。本执行器自身不发起生产部署、源码同步或自动回滚；跨设备跟进 deploy-ready 时由用户登记授权后派出的 agent 经本标准入口部署，必要时用版本化回退恢复上一份发布（见 `docs/cross-device-git-sync.md`）。隔离回归覆盖五条代表轨迹、真实 supervisor 自动接回、标准打包入口的离线全程、重复启动、Stop、部分发布、错误绑定与后续正常回收；测试依赖 HOME/CODEX_HOME 隔离和 Git fixture。真实服务的 CLI、接管回执与最终原生交回仍由 PDV 观察。
