import { z } from "zod";

import { runtimeCreationResolvedSettingsSchema } from "./api-contract";
import {
	agentConversationSessionIdentityKeySchema,
	assertNeverWorkUnitReference,
	type KanbanActor,
	kanbanBoardCardWorkUnitQualifiedReferenceSchema,
	kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema,
	normalizeWorkUnitReferenceRelativeToLocalKanbanInstance,
	type RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	recordedInterWorkUnitRelationEndpointWorkUnitReferenceSchema,
} from "./inter-work-unit-relation-ledger-event-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "./peer-kanban-instance-qualified-workspace-id";
import {
	taskCreationSourceRequestReferenceSchema,
	taskCreationSourceRequestSchema,
} from "./task-creation-record-contract";

// 10d58：任务的创始来源（读模型）。单一真相源是关系账本：runtime 读时从建卡事件、来源关系与迁移事件推出，
// 不落盘、不加卡片字段、不要求任何人补填。推不出来就如实说「未记录」或「暂不可读」，绝不猜，也绝不阻塞任何操作。
// 设计与维度说明见 docs/task-creation-origin-metadata.md。本文件被 web-ui 引用，只放 schema 与纯函数。
//
// 四个互相独立的维度 + 一个独立的迁移来历：
// - 创建者类别（creator）：谁执行了建卡——人工 / Agent / 系统代为执行 / 无法判定。
// - 创建所在实例（creationKanbanInstance）：在哪台 Kanban 实例上发起。
// - 派生来源（derivationSource）：从哪个工作单元派生而来。与关系树上的「创建时主来源」是同一条关系。
// - 来源会话（derivationSourceConversationSession）：派生来源里的哪一条会话（主会话 / 侧会话）。
// - 迁移来历（migrationHistory）：后来从哪里迁过来（同机项目迁移、跨实例认领）。迁移不改变以上四维。

export const TASK_CREATOR_CATEGORIES = ["human_user", "agent", "kanban_system_on_behalf", "undeterminable"] as const;
export type TaskCreatorCategory = (typeof TASK_CREATOR_CATEGORIES)[number];

export const TASK_CREATOR_UNDETERMINABLE_REASONS = [
	"web_ui_request_without_board_mutation_initiator_annotation",
	"kanban_cli_invocation_without_task_or_session_environment",
	"direct_runtime_trpc_caller_without_actor_evidence",
	"unresolved_actor",
	"other_kanban_instance_did_not_declare_actor",
	"other_kanban_instance_declared_actor_unreadable",
	"unknown_actor_kind",
] as const;
export type TaskCreatorUndeterminableReason = (typeof TASK_CREATOR_UNDETERMINABLE_REASONS)[number];

export const taskCreatorSchema = z.object({
	creatorCategory: z.enum(TASK_CREATOR_CATEGORIES),
	// 原始行动者种类；跨实例时是来源实例自述的内层行动者种类。
	creatorKanbanActorKind: z.string().nullable(),
	undeterminableReason: z.string().nullable(),
	// 行动者解析给出的细节（例如 unresolvedActorReason），只作诊断展示。
	undeterminableReasonDetail: z.string().nullable(),
	// 系统代为执行时的组件名；浏览器端自动流转时是发起方标注（boardMutationInitiator）。
	kanbanRuntimeSystemComponentName: z.string().nullable(),
	webUiClientSideAutomationInitiator: z.string().nullable(),
	// 来源实例自述、所属实例无法核验。
	declaredByOtherKanbanInstanceUnverified: z.boolean(),
});
export type TaskCreator = z.infer<typeof taskCreatorSchema>;

export const TASK_CREATION_KANBAN_INSTANCE_VERIFICATIONS = [
	// 本机账本记下的本机建卡。
	"recorded_by_owning_kanban_instance_ledger",
	// 来访实例经对端入口建卡：来自哪台实例由所属实例的 grant 绑定核实。
	"verified_by_peer_kanban_instance_access_grant_binding",
	// 认领导入的快照：来源实例的记载。
	"recorded_by_source_kanban_instance_before_claim",
] as const;

export const taskCreationKanbanInstanceSchema = z.object({
	// 本机持久身份读不到时为 null（不影响其余维度）。
	persistentKanbanInstanceId: z.string().nullable(),
	displayName: z.string().nullable(),
	// true：就是这条记录的所属实例（本机建卡）。
	isOwningKanbanInstanceOfThisRecord: z.boolean(),
	verification: z.enum(TASK_CREATION_KANBAN_INSTANCE_VERIFICATIONS),
});
export type TaskCreationKanbanInstance = z.infer<typeof taskCreationKanbanInstanceSchema>;

export const TASK_DERIVATION_KINDS = [
	// agent（卡或独立会话）经 CLI 建卡：派生来源与创建者恰好是同一个工作单元。
	"created_by_acting_work_unit",
	// 系统组件按某个工作单元的请求代建（onBehalfOf）。
	"created_by_system_component_on_behalf_of_work_unit",
	// 从侧会话分出独立任务。
	"split_from_side_conversation",
	// fork 了某个会话（没有更强的来源时，最早的 fork 当主来源）。
	"forked_conversation_session",
] as const;
export type TaskDerivationKind = (typeof TASK_DERIVATION_KINDS)[number];

export const taskDerivationSourceSchema = z.object({
	derivedFromWorkUnit: recordedInterWorkUnitRelationEndpointWorkUnitReferenceSchema,
	derivedFromWorkUnitDisplayLabel: z.string().nullable(),
	derivationKind: z.enum(TASK_DERIVATION_KINDS),
	// 关系树上那条创建时主来源关系；认领导入的快照里没有本机关系时为 null。
	provenanceRelationId: z.string().nullable(),
	declaredByOtherKanbanInstanceUnverified: z.boolean(),
	// 派生来源是本机卡、且它后来迁到了别的项目时，它当前所在的项目（打开用）。关系锚点里始终是不可变的初始身份。
	derivedFromKanbanBoardCardCurrentWorkspaceId: z.string().nullable().optional(),
});
export type TaskDerivationSource = z.infer<typeof taskDerivationSourceSchema>;

export const TASK_DERIVATION_SOURCE_CONVERSATION_SESSION_VERIFICATIONS = [
	// runtime 自己记下的（例如分出独立任务时的侧会话 id）。
	"recorded_by_kanban_runtime",
	// CLI 环境声明的会话 id，读时在来源卡的会话观测里找到了它。
	"declared_session_observed_in_source_work_unit",
	// CLI 环境声明的会话 id，读时没能对上（可能是会话还没被观测到，也可能声明有误）。
	"declared_unverified",
	// 另一台实例的自述。
	"declared_by_other_kanban_instance_unverified",
] as const;

export const taskDerivationSourceConversationSessionSchema = z.object({
	kanbanTaskConversationSessionId: z.string().nullable(),
	nativeConversationSessionIdentity: agentConversationSessionIdentityKeySchema.nullable(),
	// 主会话的 kanban 会话 id 与卡 id 相同；其余是侧会话。认不出所属卡时为 unknown。
	conversationSessionRole: z.enum(["main", "side", "unknown"]),
	verification: z.enum(TASK_DERIVATION_SOURCE_CONVERSATION_SESSION_VERIFICATIONS),
});
export type TaskDerivationSourceConversationSession = z.infer<typeof taskDerivationSourceConversationSessionSchema>;

export const taskMigrationHistoryEntrySchema = z.discriminatedUnion("migrationKind", [
	z.object({
		migrationKind: z.literal("project_transfer_on_same_kanban_instance"),
		fromWorkspaceId: z.string(),
		toWorkspaceId: z.string(),
		migratedAt: z.number(),
		ledgerEventId: z.string(),
	}),
	z.object({
		migrationKind: z.literal("claimed_from_other_kanban_instance"),
		sourceKanbanBoardCard: kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema,
		sourceKanbanInstanceDisplayName: z.string().nullable(),
		migratedAt: z.number(),
		// 认领由谁发起：只算迁移来历，不顶替创建者。
		claimInitiator: taskCreatorSchema.nullable(),
		ledgerEventId: z.string(),
	}),
]);
export type TaskMigrationHistoryEntry = z.infer<typeof taskMigrationHistoryEntrySchema>;

export const TASK_CREATION_ORIGIN_RECORD_STATES = ["recorded", "not_recorded", "unavailable"] as const;
export const TASK_CREATION_ORIGIN_NOT_RECORDED_REASONS = [
	// 这张卡在关系账本启用时就已存在（首次见于激活基线）。
	"card_predates_relation_ledger_live_capture",
	// 账本先见到这张卡的修改、没见到建卡（例如漏斗之外的写入）。
	"creation_not_captured_by_ledger",
	// 账本不认识这一世卡片。
	"card_unknown_to_relation_ledger",
	// 这张卡是从另一台实例认领来的，但没有（合规的）创始来源导入：认领动作不顶替创始来源。
	"claimed_from_other_kanban_instance_without_imported_creation_origin",
] as const;
export type TaskCreationOriginNotRecordedReason = (typeof TASK_CREATION_ORIGIN_NOT_RECORDED_REASONS)[number];

// ad16b 认领建卡事件的意图种类：认领发起人只进迁移来历，不顶替创建者，也不投影 created_by。
export const PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND = "peer_instance_task_claimed";

// 派生来源为 null 时的含义：确实不是从工作单元派生（例如界面里直接新建），还是证据不足、无法判定。
export const TASK_DERIVATION_SOURCE_ABSENCES = ["not_derived_from_a_work_unit", "not_determinable"] as const;

export const TASK_CREATION_ORIGIN_SOURCES = [
	"owning_kanban_instance_ledger",
	// 认领导入：四个维度取自来源实例在认领那一刻读出的记载。
	"imported_from_source_kanban_instance_at_claim",
] as const;

export const taskCreationOriginSchema = z.object({
	recordState: z.enum(TASK_CREATION_ORIGIN_RECORD_STATES),
	notRecordedReason: z.string().nullable(),
	unavailableReason: z.string().nullable(),
	subjectKanbanBoardCard: kanbanBoardCardWorkUnitQualifiedReferenceSchema.nullable(),
	createdAt: z.number().nullable(),
	creator: taskCreatorSchema.nullable(),
	creationKanbanInstance: taskCreationKanbanInstanceSchema.nullable(),
	derivationSource: taskDerivationSourceSchema.nullable(),
	derivationSourceConversationSession: taskDerivationSourceConversationSessionSchema.nullable(),
	// 只在 recorded 且 derivationSource 为 null 时有值；旧快照没有这个字段。
	derivationSourceAbsence: z.enum(TASK_DERIVATION_SOURCE_ABSENCES).nullable().optional(),
	creationOriginSource: z.enum(TASK_CREATION_ORIGIN_SOURCES).nullable(),
	migrationHistory: z.array(taskMigrationHistoryEntrySchema),
	creationLedgerEventId: z.string().nullable(),
	resolvedStartupSettings: runtimeCreationResolvedSettingsSchema.optional(),
	sourceRequestReference: taskCreationSourceRequestReferenceSchema.optional(),
});
export type TaskCreationOrigin = z.infer<typeof taskCreationOriginSchema>;

export function buildUnavailableTaskCreationOrigin(unavailableReason: string): TaskCreationOrigin {
	return {
		recordState: "unavailable",
		notRecordedReason: null,
		unavailableReason,
		subjectKanbanBoardCard: null,
		createdAt: null,
		creator: null,
		creationKanbanInstance: null,
		derivationSource: null,
		derivationSourceConversationSession: null,
		creationOriginSource: null,
		migrationHistory: [],
		creationLedgerEventId: null,
	};
}

// `workUnit.getTaskCreationOrigin`（workspace 作用域、对端 read 档）。失败不抛给调用方，只给 recordState=unavailable。
export const getTaskCreationOriginRequestSchema = z.object({
	taskId: z.string().trim().min(1),
	taskIncarnationCreatedAtEpochMs: z.number().optional(),
	includeSourceRequest: z.boolean().optional(),
});
export type GetTaskCreationOriginRequest = z.infer<typeof getTaskCreationOriginRequestSchema>;

export const TASK_CREATION_SOURCES = [
	"manual",
	"task_agent",
	"standalone_agent",
	"sidebar_agent",
	"system",
	"browser_automation",
	"unknown",
] as const;
export type TaskCreationSource = (typeof TASK_CREATION_SOURCES)[number];

// 使用已解析的创建者，保留跨设备声明的校验结果。派生关系不决定创建者。
export function classifyTaskCreationSource(creator: TaskCreator | null): TaskCreationSource {
	if (!creator || creator.creatorCategory === "undeterminable") return "unknown";
	if (creator.creatorCategory === "human_user") return "manual";
	switch (creator.creatorKanbanActorKind) {
		case "kanban_board_card_work_unit":
			return "task_agent";
		case "kanban_unmanaged_standalone_agent_conversation_session_work_unit":
			return "standalone_agent";
		case "kanban_home_sidebar_agent_session_not_a_work_unit":
			return "sidebar_agent";
		case "kanban_runtime_system_component":
			return "system";
		case "kanban_web_ui_client_side_automation_with_verified_page_load_nonce":
			return "browser_automation";
		default:
			return "unknown";
	}
}

// 卡片角标按所属 workspace 合并读取。结果与请求一一对应，缺少创始来源时留空，不携带来源原文。
export const TASK_CREATOR_CATEGORY_BATCH_LIMIT = 64;
export const getTaskCreatorCategoriesRequestSchema = z.object({
	includeSources: z.boolean().optional(),
	tasks: z
		.array(z.object({ taskId: z.string().trim().min(1), createdAt: z.number() }))
		.min(1)
		.max(TASK_CREATOR_CATEGORY_BATCH_LIMIT),
});
export const taskCreatorCategoriesSchema = z
	.array(z.enum(TASK_CREATOR_CATEGORIES).nullable())
	.max(TASK_CREATOR_CATEGORY_BATCH_LIMIT);
// 筛选按 50 张一批限制 GET 长度。未指定 includeSources 的角标客户端仍收到原数组。
export const TASK_CREATION_FILTER_BATCH_SIZE = 50;
export const taskCreationSourcesResponseSchema = z.object({
	// 新建和认领时账本可能晚于看板广播，null 留给客户端补查。
	matches: z.array(z.boolean().nullable()).max(TASK_CREATOR_CATEGORY_BATCH_LIMIT),
	sources: z.array(z.string().min(1).nullable()).max(TASK_CREATOR_CATEGORY_BATCH_LIMIT).optional(),
});
export const getTaskCreatorCategoriesResponseSchema = z.union([
	taskCreatorCategoriesSchema,
	taskCreationSourcesResponseSchema,
]);
export type GetTaskCreatorCategoriesRequest = z.infer<typeof getTaskCreatorCategoriesRequestSchema>;
export type GetTaskCreatorCategoriesResponse = z.infer<typeof getTaskCreatorCategoriesResponseSchema>;

export const kanbanInstanceIdentityForTaskCreationOriginSchema = z.object({
	persistentKanbanInstanceId: z.string(),
	displayName: z.string(),
});

export const getTaskCreationOriginResponseSchema = z.object({
	taskCreationOrigin: taskCreationOriginSchema,
	sourceRequest: taskCreationSourceRequestSchema.nullable().optional(),
	// 这条记录的所属实例（读时取本机持久身份；读不到为 null）。
	owningKanbanInstance: kanbanInstanceIdentityForTaskCreationOriginSchema.nullable(),
	// 读取方自己的持久实例 ID：所属实例先填自己；经转发时由来访实例改成它自己的，界面据此判断「本机」。
	readerPersistentKanbanInstanceId: z.string().nullable(),
});
export type GetTaskCreationOriginResponse = z.infer<typeof getTaskCreationOriginResponseSchema>;

// ---------------------------------------------------------------------------------------------
// 行动者 → 创建者类别（纯函数，单测锁定）。跨实例的转发行动者按来源实例自述的内层行动者再映射一次。
// ---------------------------------------------------------------------------------------------

function buildTaskCreator(
	creatorCategory: TaskCreatorCategory,
	overrides: Partial<Omit<TaskCreator, "creatorCategory">> = {},
): TaskCreator {
	return {
		creatorCategory,
		creatorKanbanActorKind: null,
		undeterminableReason: null,
		undeterminableReasonDetail: null,
		kanbanRuntimeSystemComponentName: null,
		webUiClientSideAutomationInitiator: null,
		declaredByOtherKanbanInstanceUnverified: false,
		...overrides,
	};
}

function readStringField(value: Record<string, unknown>, fieldName: string): string | null {
	const fieldValue = value[fieldName];
	return typeof fieldValue === "string" ? fieldValue : null;
}

// 读盘容忍：actor 是账本里读出来的 passthrough 对象，未知种类落为「无法判定」。
export function mapKanbanActorToTaskCreator(
	actor: KanbanActor | Record<string, unknown> | null,
	options: { declaredByOtherKanbanInstance?: boolean } = {},
): TaskCreator {
	const declaredByOtherKanbanInstanceUnverified = options.declaredByOtherKanbanInstance === true;
	if (actor === null || typeof actor !== "object") {
		return buildTaskCreator("undeterminable", {
			undeterminableReason: declaredByOtherKanbanInstanceUnverified
				? "other_kanban_instance_did_not_declare_actor"
				: "unresolved_actor",
			declaredByOtherKanbanInstanceUnverified,
		});
	}
	const actorRecord = actor as Record<string, unknown>;
	const kanbanActorKind = readStringField(actorRecord, "kanbanActorKind");
	const common = { creatorKanbanActorKind: kanbanActorKind, declaredByOtherKanbanInstanceUnverified };
	switch (kanbanActorKind) {
		case "kanban_web_ui_user_gesture_with_verified_page_load_nonce":
			return buildTaskCreator("human_user", common);
		case "kanban_board_card_work_unit":
		case "kanban_unmanaged_standalone_agent_conversation_session_work_unit":
		case "kanban_home_sidebar_agent_session_not_a_work_unit":
			return buildTaskCreator("agent", common);
		case "kanban_runtime_system_component":
			return buildTaskCreator("kanban_system_on_behalf", {
				...common,
				kanbanRuntimeSystemComponentName: readStringField(actorRecord, "kanbanRuntimeSystemComponentName"),
			});
		case "kanban_web_ui_client_side_automation_with_verified_page_load_nonce":
			return buildTaskCreator("kanban_system_on_behalf", {
				...common,
				webUiClientSideAutomationInitiator: readStringField(actorRecord, "boardMutationInitiator"),
			});
		case "kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation":
			return buildTaskCreator("undeterminable", {
				...common,
				undeterminableReason: "web_ui_request_without_board_mutation_initiator_annotation",
			});
		case "kanban_cli_invocation_without_task_or_session_environment":
			return buildTaskCreator("undeterminable", {
				...common,
				undeterminableReason: "kanban_cli_invocation_without_task_or_session_environment",
			});
		case "direct_runtime_trpc_caller_without_cli_actor_header_or_web_ui_page_load_nonce":
			return buildTaskCreator("undeterminable", {
				...common,
				undeterminableReason: "direct_runtime_trpc_caller_without_actor_evidence",
			});
		case "unresolved_actor":
			return buildTaskCreator("undeterminable", {
				...common,
				undeterminableReason: "unresolved_actor",
				undeterminableReasonDetail: readStringField(actorRecord, "unresolvedActorReason"),
			});
		case "kanban_peer_instance_forwarded_actor": {
			// 嵌套转发（来源实例的行动者本身又是转发来的）不再展开：自述链只信一层。
			const declaredActor = actorRecord.actorAsResolvedByOriginKanbanInstance;
			if (declaredActor === null || declaredActor === undefined) {
				return buildTaskCreator("undeterminable", {
					creatorKanbanActorKind: null,
					undeterminableReason: "other_kanban_instance_did_not_declare_actor",
					declaredByOtherKanbanInstanceUnverified: true,
				});
			}
			if (
				typeof declaredActor !== "object" ||
				Array.isArray(declaredActor) ||
				(declaredActor as Record<string, unknown>).kanbanActorKind === "kanban_peer_instance_forwarded_actor"
			) {
				return buildTaskCreator("undeterminable", {
					creatorKanbanActorKind: null,
					undeterminableReason: "other_kanban_instance_declared_actor_unreadable",
					declaredByOtherKanbanInstanceUnverified: true,
				});
			}
			return mapKanbanActorToTaskCreator(declaredActor as Record<string, unknown>, {
				declaredByOtherKanbanInstance: true,
			});
		}
		default:
			return buildTaskCreator("undeterminable", { ...common, undeterminableReason: "unknown_actor_kind" });
	}
}

// ---------------------------------------------------------------------------------------------
// 跨实例命名空间换算（ad16b 认领导入时用）。
// ---------------------------------------------------------------------------------------------

// 经本机转发读到的另一实例应答里，那台实例的本机卡片引用带着限定项目 ID（`<实例>~<workspaceId>`，转发层的改写）。
// 写进本机账本前要换成「另一实例上的工作单元」，否则限定 ID 会进入本机的卡片引用与索引。
// 指向本机自己的另一实例引用（转发层已还原成本机引用）保持不动。
export function liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
): RecordedInterWorkUnitRelationEndpointWorkUnitReference {
	if (workUnit.workUnitType !== "kanban_board_card") return workUnit;
	const qualified = parsePeerKanbanInstanceQualifiedWorkspaceId(workUnit.workspaceId);
	if (!qualified) return workUnit;
	return {
		workUnitType: "kanban_work_unit_on_other_kanban_instance",
		owningPersistentKanbanInstanceId: qualified.persistentKanbanInstanceId,
		workUnitInOwningKanbanInstanceNamespace: { ...workUnit, workspaceId: qualified.workspaceId },
	};
}

// 把来源实例（所属实例）应答里的工作单元引用换算到读取方（本机）的命名空间。**只能对来源实例的原始应答做一次**：
// - 来源实例自己的本机引用：直连对端入口时是裸 workspaceId，经本机转发层改写后是限定 ID（`<实例>~<ws>`）。
//   都换成「另一实例上的工作单元」（来源实例）。
// - 另一实例上的工作单元：内层实例就是本机时还原成本机引用，否则原样保留。
// 换算之后，裸的本机引用就是读取方自己的；再换算一次会把它误包成来源实例的。本机转发层对 workUnit.getTaskCreationOrigin
// 的应答已经做过这一步（见 peer-kanban-instance-trpc-request-forwarder.ts），经转发读到的结果不能再换算。
export function relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
	input: { sourcePersistentKanbanInstanceId: string; localPersistentKanbanInstanceId: string },
): RecordedInterWorkUnitRelationEndpointWorkUnitReference {
	switch (workUnit.workUnitType) {
		case "kanban_work_unit_on_other_kanban_instance":
			return normalizeWorkUnitReferenceRelativeToLocalKanbanInstance(
				workUnit,
				input.localPersistentKanbanInstanceId,
			);
		case "kanban_board_card": {
			const lifted = liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference(workUnit);
			return lifted !== workUnit
				? normalizeWorkUnitReferenceRelativeToLocalKanbanInstance(lifted, input.localPersistentKanbanInstanceId)
				: {
						workUnitType: "kanban_work_unit_on_other_kanban_instance",
						owningPersistentKanbanInstanceId: input.sourcePersistentKanbanInstanceId,
						workUnitInOwningKanbanInstanceNamespace: workUnit,
					};
		}
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return {
				workUnitType: "kanban_work_unit_on_other_kanban_instance",
				owningPersistentKanbanInstanceId: input.sourcePersistentKanbanInstanceId,
				workUnitInOwningKanbanInstanceNamespace: workUnit,
			};
		default:
			return assertNeverWorkUnitReference(workUnit);
	}
}

// 整份创始来源的换算：只换派生来源（唯一的工作单元端点）。还原成读取方本机引用时，来源实例拼的展示名（「…on Kanban
// instance <读取方>」）已不贴切，清空交给读取方自己展示；来源卡的「当前所在项目」属于来源实例的命名空间，一并清空。
// subjectKanbanBoardCard 与迁移来历原样保留（前者只能是卡片引用，后者只作展示，二者都不参与本机关系）。
export function relocateTaskCreationOriginFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
	origin: TaskCreationOrigin,
	input: { sourcePersistentKanbanInstanceId: string; localPersistentKanbanInstanceId: string },
): TaskCreationOrigin {
	if (!origin.derivationSource) return origin;
	const derivedFromWorkUnit = relocateWorkUnitReferenceFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
		origin.derivationSource.derivedFromWorkUnit,
		input,
	);
	const relocatedIntoReaderLocalWorkUnit =
		derivedFromWorkUnit.workUnitType !== "kanban_work_unit_on_other_kanban_instance";
	return {
		...origin,
		derivationSource: {
			...origin.derivationSource,
			derivedFromWorkUnit,
			derivedFromWorkUnitDisplayLabel: relocatedIntoReaderLocalWorkUnit
				? null
				: origin.derivationSource.derivedFromWorkUnitDisplayLabel,
			derivedFromKanbanBoardCardCurrentWorkspaceId: relocatedIntoReaderLocalWorkUnit
				? null
				: (origin.derivationSource.derivedFromKanbanBoardCardCurrentWorkspaceId ?? null),
		},
	};
}

// ad16b 认领导入用：直连来源实例的对端入口读到 workUnit.getTaskCreationOrigin 后，换算成可以写进本机账本的快照。
// 除派生来源的换算外，subjectKanbanBoardCard（来源实例上的卡，导入后由读模型换成本机新卡）清空，
// 避免来源实例的项目 ID 以卡片引用的形状落进本机账本；来源卡另由 payload.sourceKanbanBoardCardOnOtherKanbanInstance 给出。
// 经本机转发层读到的应答已经换算过，不能再用这个函数。
export function buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead(
	originReadDirectlyFromSourceKanbanInstance: TaskCreationOrigin,
	input: { sourcePersistentKanbanInstanceId: string; localPersistentKanbanInstanceId: string },
): TaskCreationOrigin {
	return {
		...relocateTaskCreationOriginFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
			originReadDirectlyFromSourceKanbanInstance,
			input,
		),
		subjectKanbanBoardCard: null,
	};
}

// ---------------------------------------------------------------------------------------------
// 账本事件 payload（10d58 新增的两种 task_mutation_event）
// ---------------------------------------------------------------------------------------------

// 发起方记下「本机的谁在另一实例上建了哪张卡」。行动者在信封里（发起方本机的完整解析结果）。
export const taskCardCreationOnOtherKanbanInstanceConfirmedEventPayloadSchema = z.object({
	subjectKanbanBoardCardOnOtherKanbanInstance: kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema.refine(
		(reference) => reference.workUnitInOwningKanbanInstanceNamespace.workUnitType === "kanban_board_card",
		{ message: "subject must be a Kanban board card on the other instance" },
	),
	owningKanbanInstanceDisplayNameAtConfirmation: z.string().nullable(),
	peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: z.string().nullable(),
	confirmedByProcedurePath: z.string(),
});
export type TaskCardCreationOnOtherKanbanInstanceConfirmedEventPayload = z.infer<
	typeof taskCardCreationOnOtherKanbanInstanceConfirmedEventPayloadSchema
>;

export function buildIdempotencyKeyOfTaskCardCreationOnOtherKanbanInstanceConfirmedEvent(input: {
	owningPersistentKanbanInstanceId: string;
	workspaceId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}): string {
	return [
		"other-instance-card-created",
		input.owningPersistentKanbanInstanceId,
		input.workspaceId,
		input.taskId,
		String(input.taskIncarnationCreatedAtEpochMs),
	].join(":");
}

// ad16b 认领后在新所属实例上写：主语（subjectKanbanBoardCard）是本机新卡；行动者（信封）是认领发起人。
// importedTaskCreationOriginSnapshot 必须已换算到本机命名空间：来源实例的本机引用 → 另一实例上的工作单元，
// 指向本机的另一实例引用 → 本机引用（见 liftPeerQualifiedKanbanBoardCardReferenceIntoOtherKanbanInstanceReference
// 与 normalizeWorkUnitReferenceRelativeToLocalKanbanInstance）。
export const taskCreationOriginImportedFromSourceKanbanInstanceCardEventPayloadSchema = z.object({
	subjectKanbanBoardCard: kanbanBoardCardWorkUnitQualifiedReferenceSchema,
	sourceKanbanBoardCardOnOtherKanbanInstance: kanbanWorkUnitOnOtherKanbanInstanceReferenceSchema,
	sourceKanbanInstanceDisplayNameAtClaim: z.string().nullable(),
	importedTaskCreationOriginSnapshot: taskCreationOriginSchema,
});
export type TaskCreationOriginImportedFromSourceKanbanInstanceCardEventPayload = z.infer<
	typeof taskCreationOriginImportedFromSourceKanbanInstanceCardEventPayloadSchema
>;
