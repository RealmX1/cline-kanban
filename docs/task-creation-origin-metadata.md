# 任务创始来源（Task Creation Origin）

每张卡都能回答「从哪来」：谁建的、在哪台 Kanban 实例上建的、派生自哪个工作单元的哪条会话，以及后来从哪里迁过来。本机建卡与跨设备建卡都能在任务元数据和任务关系里关联回原来的来源（10d58）。

唯一的真相源是工作单元间关系账本（`docs/context-inter-work-unit-relation-modeling-overhaul.md`）。创始来源从建卡事件和关系读时推导，按可取得的证据显示。服务端随建卡事件自动留存已解析的启动设置和已定位的输入引用，原文仅在所属实例显式查询时返回。缺少记录时显示「未记录」或「暂不可读」。详见[正文结构与创建记录](task-initial-prompt-structured-markup.md)。

## 维度

四个互相独立的维度，外加一个独立的迁移来历：

| 维度 | 回答 | 取值 | 可信度 |
| --- | --- | --- | --- |
| 创建者类别 `creator` | 谁执行了建卡 | 人工 `human_user` / Agent `agent` / 系统代为执行 `kanban_system_on_behalf`（附组件名或浏览器端自动流转的发起方标注）/ 无法判定 `undeterminable`（附原因） | 本机账本；跨实例时标「对方设备自述，未核实」 |
| 创建所在实例 `creationKanbanInstance` | 在哪台实例上发起 | 持久实例 ID 与显示名；`isOwningKanbanInstanceOfThisRecord` 表示就是所属实例 | 跨实例时由所属实例的 grant 绑定核实 |
| 派生来源 `derivationSource` | 从哪个工作单元派生 | 本机卡、本机独立会话或另一实例上的工作单元，加派生方式 | 跨实例时标未核实 |
| 来源会话 `derivationSourceConversationSession` | 派生来源里的哪条会话 | kanban 会话 ID、原生会话身份、主会话 / 侧会话 | 见下文「来源会话的核对」 |
| 迁移来历 `migrationHistory`（可多条） | 后来从哪里迁过来 | 同机项目迁移；跨实例认领 | 迁移不改变以上四维 |

几点设计取舍：

- **「哪个任务」不是「Agent 创建」的子属性。** 人工在侧会话里点「分出独立任务」也有派生来源，系统组件也会按某张卡的请求代建。agent 经 CLI 建卡时派生来源恰好就是创建者那张卡，这是重合，不是从属。
- **派生来源就是关系树上的创建时主来源**（`findCreationTimePrimaryProvenanceRelationIdOfCard`：分出 > created_by > 最早的 fork；采纳永不当主来源）。元数据与关系树的父节点因此永远一致。
- **可信度按维度分开标。** 「来自哪台设备」由授权核实；「那台设备上的哪张卡、是人还是 agent」是对方自述。

## 行动者 → 创建者类别

纯函数 `mapKanbanActorToTaskCreator`（`src/core/task-creation-origin-contract.ts`），单测锁定：

| `kanbanActorKind` | 类别 |
| --- | --- |
| `kanban_web_ui_user_gesture_with_verified_page_load_nonce` | 人工 |
| `kanban_board_card_work_unit`、`kanban_unmanaged_standalone_agent_conversation_session_work_unit`、`kanban_home_sidebar_agent_session_not_a_work_unit` | Agent。旧侧栏身份仅用于历史归类。任务终端里人手敲的 CLI 也落在这里：CLI 永远不记为用户 |
| `kanban_runtime_system_component` | 系统代为执行；有 `onBehalfOf` 时它就是派生来源 |
| `kanban_web_ui_client_side_automation_with_verified_page_load_nonce` | 系统代为执行（浏览器端自动流转） |
| Web 缺标注请求、无环境 CLI、裸 tRPC 调用方、`unresolved_actor` | 无法判定（附原因；`unresolved_actor` 还附 `unresolvedActorReason`） |
| `kanban_peer_instance_forwarded_actor` | 按来源实例自述的内层行动者再映射一次，标未核实。自述缺失、不是对象、嵌套转发，或自述的卡 / 独立会话形状不合法时，都是无法判定 |

为了让人工建卡不落进「无法判定」，三条 Web 建卡入口都带逐卡发起方标注 `boardMutationInitiatorOfNewBacklogTaskCard: "web_ui_user_gesture"`：分出独立任务（`independentTaskCreation.create`）、Bug 报告浮钮（`workspace.addBacklogTask`）、跨实例界面建卡。标注只在页面 nonce 已校验时生效，CLI 声明头仍然优先，规则与整板保存的逐卡标注相同。系统组件代建时用 `buildTaskMutationIntentForKanbanRuntimeSystemComponent(kind, component, { onBehalfOfInitiatingWorkUnit })` 传上「按谁的请求」，例如 support triage 按来源任务建卡。

## 推导规则

组装在 `src/inter-work-unit-relation-ledger/task-creation-origin-projection.ts`，与记录型关系共用同一份投影状态：

- **身份投影**保留建卡事件信封里与来源有关的部分（`creationEventEnvelope`）：会话 ID、原生会话身份、意图种类、捕获方式、事件 ID、渠道；另外按顺序保留项目迁移与认领导入（`taskCreationOriginMigrationEvents`）。
- **记录状态** `recordState`：
  - `recorded`：账本见到了这一世的建卡事件。
  - `not_recorded`：`card_predates_relation_ledger_live_capture`（首次见于激活基线）、`creation_not_captured_by_ledger`（先见到修改、没见到建卡，例如漏斗之外的写入）、`card_unknown_to_relation_ledger`、`claimed_from_other_kanban_instance_without_imported_creation_origin`（认领来的卡没有合规的创始来源导入：认领动作不是创建，不把认领发起人当创建者）。
- **派生来源为空**时 `derivationSourceAbsence` 说明是哪种：`not_derived_from_a_work_unit`（例如界面里直接新建、历史侧栏 agent）或 `not_determinable`（创建者无法判定，派生来源同样无从判定）。
  - `unavailable`：投影读不到（runtime 离线、账本不可用、旧 runtime 没有这个 procedure）。
- **来源会话的核对**：
  - 分出独立任务：侧会话 ID 由 runtime 记下（`recorded_by_kanban_runtime`）。
  - agent 经 CLI 建卡：会话标识来自 CLI 环境声明。**声明了的每一项都要对上**才是 `declared_session_observed_in_source_work_unit`：kanban 会话 ID 等于卡 ID 或在来源卡的会话观测里，原生会话身份在来源卡的会话归属时段里；任一项对不上为 `declared_unverified`。
  - fork：原生会话身份来自关系专有属性。
  - 跨实例：来自转述的会话上下文，`declared_by_other_kanban_instance_unverified`。
  - **主会话还是侧会话**按派生那一刻判：主会话可以交接给协作会话（卡片字段 `mainTaskConversationSessionId`），所以建卡与分出的来源关系在专有属性 `sourceCardMainTaskConversationSessionIdFieldSha256AtEvent` 里记下当时这个字段的指纹（null = 字段不存在，主会话就是卡 ID）。跨实例时由来访实例按它自己卡片当时的绑定判好角色随会话上下文转述（`kanbanTaskConversationSessionRole`）。

## 另一实例上的工作单元

跨设备的来源用记录型关系的第三种端点表达（`src/core/inter-work-unit-relation-ledger-event-contract.ts`）：

```ts
{
  workUnitType: "kanban_work_unit_on_other_kanban_instance",
  owningPersistentKanbanInstanceId: "<12 位 [a-z0-9]>",
  // 所属实例命名空间里的本机形状引用：项目 ID 是所属实例的裸 ID，卡必带代次
  workUnitInOwningKanbanInstanceNamespace: { workUnitType: "kanban_board_card", ... } | { workUnitType: "kanban_unmanaged_standalone_agent_conversation_session", ... },
}
```

- 工作单元键 `other_kanban_instance:<实例ID>:<内层键>`；显示名不进身份，读时由 grant 与配对记录解析，取不到时用关系专有属性里事件当时的快照。
- `normalizeWorkUnitReferenceRelativeToLocalKanbanInstance`：内层实例就是读取方自己时还原成本机引用。
- `relocateTaskCreationOriginFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace`：把来源实例的创始来源换算到读取方命名空间——来源实例自己的本机引用（裸 ID 或限定 ID）换成另一实例上的工作单元，指向读取方的还原成本机引用。**只能对来源实例的原始应答做一次**：换算之后的裸引用就是读取方自己的，再换一次会被误包成来源实例的。本机转发层对 `workUnit.getTaskCreationOrigin` 的应答已经做过这一步（只换派生来源；迁移来历与 `subjectKanbanBoardCard` 原样保留），经转发读到的结果不能再换算。
- 端点联合 `recordedInterWorkUnitRelationEndpointWorkUnitReferenceSchema` 只用于记录型关系与读侧展示。写入面、行动者、onBehalfOf 仍用本机两型的 `interWorkUnitRelationWorkUnitReferenceSchema`，类型上就拒绝这一型。消费方一律穷尽分派（`assertNeverWorkUnitReference`），不能把「不是卡」当成「是独立会话」。
- 转发改写器把 `workUnitInOwningKanbanInstanceNamespace` 当不透明子树，不给内层的项目 ID 加限定。

## 跨设备建卡

以「来访实例 B 上一张卡的 agent 在所属实例 A 的项目里建卡」为例：

1. B 的转发层解析本机发起方，连同会话上下文转述给 A（`originActorConversationSessionContext`，见 `docs/peer-kanban-instance-access-and-unified-board.md`「来源归因」）。
2. A 记建卡事件，行动者是 `kanban_peer_instance_forwarded_actor`。投影按自述的卡投影 `provenance_created_by`，锚点是 B 上的那张卡，专有属性带 `anchorIdentityDeclaredByOriginKanbanInstanceUnverified: true` 与 `originKanbanInstanceDisplayNameAtEvent`。A 上已有的跨实例建卡事件在投影重放后自动获得创始来源，只是没有会话上下文。
3. B 拿到成功应答（或按原幂等键查到结果）后，在本机账本后台补记 `task_card_creation_on_other_kanban_instance_confirmed`：主语是 A 上的卡，锚点是 B 本机的行动者工作单元，`subjectWorkspaceId` / `subjectTaskId` 为 null，payload 键名 `subjectKanbanBoardCardOnOtherKanbanInstance` 让身份投影不把它当本机卡；幂等键 `other-instance-card-created:<A>:<ws>:<taskId>:<代次>`。行动者不是工作单元（人工、无环境 CLI）时与本机建卡一样不投影关系。事件记在**原发起方**名下：转发建卡请求时，转发层按「所属实例 + 项目 + 幂等键」在进程内记下当时的发起方（先到者为准，保留 7 天、至多 2000 条）；之后无论是同键重试的应答还是按原键查到的结果，都用它。按原键查询而本进程没见过原请求（例如 runtime 重启过）时不补记——宁可少一条关系，也不记到补查者名下。
4. 主来源规则只用于主语是本机卡的关系；主语是另一实例上的卡的关系不参与。

B 在本次改动之前发起的跨实例建卡，B 侧没有反向记录。

## 迁移与认领

- **同机项目迁移**：卡的身份不变，创始来源不变；`task_card_project_transfer_completed` 在迁移来历里记一条（从哪个项目到哪个项目、何时）。重复项目合并保持任务号与工作树，不另记。
- **跨实例认领**（ad16b 实现写入，本任务提供契约与投影）：认领后在新所属实例上写 `task_creation_origin_imported_from_source_kanban_instance_card`。
  - 信封行动者是认领发起人，只进迁移来历，不顶替创建者；主语是本机新卡。
  - payload（`taskCreationOriginImportedFromSourceKanbanInstanceCardEventPayloadSchema`）：`subjectKanbanBoardCard`、`sourceKanbanBoardCardOnOtherKanbanInstance`、`sourceKanbanInstanceDisplayNameAtClaim`、`importedTaskCreationOriginSnapshot`（来源实例经 `workUnit.getTaskCreationOrigin` 读出的原样快照）。
  - 快照取法：认领作业直连来源实例的对端入口读 `workUnit.getTaskCreationOrigin`，再用 `buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead` 换算（派生来源换算一次，`subjectKanbanBoardCard` 清空，避免来源实例的项目 ID 以卡片引用的形状落进本机账本）。经本机转发层读到的应答已经换算过，不能再用它。投影入口与读模型对快照锚点再兜一次底：带限定项目 ID 的卡片引用换成另一实例上的工作单元，换不了就不投影。
  - 投影：新卡的创始来源取快照（`creationOriginSource: imported_from_source_kanban_instance_at_claim`，所在实例标「来源设备记载」），按快照的派生来源投影一条 `provenance_created_by`（专有属性 `importedFromSourceKanbanInstanceAtClaim: true`），它成为新卡的创建时主来源；迁移来历追加一条「自某实例认领」。认领建卡事件本身（意图 `peer_instance_task_claimed`，常量 `PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND`）不产生来源关系，即使它的行动者是某张卡的 agent。导入缺失或快照不合契约时，这张卡的创始来源是「未记录」（`claimed_from_other_kanban_instance_without_imported_creation_origin`），不把认领动作当成创建；同为 created_by 时认领导入的那条优先成为创建时主来源。
- **账本启用前的卡**：显示「未记录（早于关系账本启用）」，不回填、不猜。

## 投影版本

`RECORDED_INTER_WORK_UNIT_RELATION_PROJECTION_TABLE_VERSION` 原创始来源实现由 6 升到 7，增加建卡快照后升到 8，ad16b M9 增加跨实例接续关系后升到 9。版本号只决定从头重放（3484 实测冷启动约 0.6s），没有持久缓存要迁移。之后再改投影规则继续递增；与 ad16b 的约定是谁后合入谁取下一个号。

## 展示面

- `workUnit.getTaskCreationOrigin`（query、workspace 作用域、对端 read 档）：返回 `taskCreationOrigin`、`owningKanbanInstance`、`readerPersistentKanbanInstanceId`。读不到不抛错，只给 `recordState: "unavailable"` 与原因。应答不含 grant ID；对端出口另外按键名剔除 `peerKanbanInstanceAccessGrantId`。派生来源是本机卡时附 `derivedFromKanbanBoardCardCurrentWorkspaceId`（它后来迁到别的项目时，打开去它当前所在的项目）。CLI 在所属实例读不到、回落到旧看板时不再读它。
- CLI：`task get`（含 `--instance` 与 `get-current-task`）输出 `taskCreationOrigin`；读不到时同样只是 `unavailable`，不让命令失败。邻域文本能渲染另一实例上的端点，例如 `was created by task cc1b8 [cline-kanban] on Kanban instance ws-b (declared by ws-b, unverified; …)`。
- 会话启动时的关系快照（dd2db 阶段 1b 起的现有机制，`src/prompts/inter-work-unit-relation-neighborhood-append-system-prompt.ts`）与 CLI 共用同一份邻域文本，跨设备建的卡照本机一样列出来源。不进 initial prompt，也不进消息正文。
- 界面：详情的「任务信息与进展」浮层与手机卡头有「创始来源」一组；Relations 面板与「关联」预览按钮能显示另一实例上的端点（不做原地卡片预览）。看板卡面不变：关系数据不在推流里。

## 不阻塞

- 创始来源全部读时推导；推导异常降级为 `unavailable` 或 `not_recorded`。
- 反向事件在后台写、不等待，写不进去只记诊断；转述头超长时整个省略。
- 不新增任何必填输入、确认步骤或要求 agent 补充的核验，不改变建卡、启动、认领的成败。
- 建卡在账本不可用时 fail-closed（分配 ID、锁内对账、记 pending）是现状，本功能不触及。

## 不做的

- 可编辑的创始来源字段；回填账本启用前的卡。
- 跨实例的交互轴关系（给另一实例的卡发消息、移列、改需求）：仍只在所属实例的来访记录与账本里。
- 看板卡面上的来源徽标。

## 验证

- 单测：`test/runtime/inter-work-unit-relation-ledger/task-creation-origin-projection.test.ts`（行动者映射、各建卡路径、未记录的三种原因、项目迁移、跨实例两侧、形状校验、认领导入、规范化、改写器的不透明子树、版本号）；`test/runtime/peer-kanban-instance-access/peer-kanban-instance-trpc-request-forwarder.test.ts`（会话上下文转述、手势细化、反向事件触发与不影响应答、读取方改写）；`test/runtime/trpc/workspace-api.test.ts`（Bug 报告入口的标注）。
- 双实例集成测试：`test/integration/peer-kanban-instance-access-between-two-isolated-instances.integration.test.ts` 的「跨实例建卡的创始来源」。
- 手工核对必须用隔离 HOME 与 `KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT` 起实例：账本只追加，写进真实 HOME 删不掉。
