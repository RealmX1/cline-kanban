import { z } from "zod";

import type {
	AgentConversationSessionIdentityKey,
	CommittedInterWorkUnitRelationLedgerEvent,
	InterWorkUnitRelationWorkUnitReference,
	KanbanWorkUnitOnOtherKanbanInstanceReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import { PERSISTENT_KANBAN_INSTANCE_ID_PATTERN } from "../core/peer-kanban-instance-qualified-workspace-id";

// 10d58：所属实例读「来访实例自述的发起方」。自述无法核验，所以只做**形状**上的严格校验：
// ID 字符集、卡必带代次、不接受带实例限定的项目 ID。校验通过的才投影成「另一实例上的工作单元」，
// 只供溯源与展示；它在确认、门、义务规则里仍按「未解析」处理（isKanbanActorTreatedAsUnresolved…）。

const declaredWorkspaceIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,127}$/u);
const declaredTaskIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const declaredConversationSessionHostKanbanAgentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const declaredNativeConversationSessionIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,200}$/u);

const declaredKanbanBoardCardSchema = z.object({
	workUnitType: z.literal("kanban_board_card"),
	workspaceId: declaredWorkspaceIdSchema,
	taskId: declaredTaskIdSchema,
	taskIncarnationCreatedAtEpochMs: z.number().int().positive(),
});

const declaredStandaloneSessionSchema = z.object({
	workUnitType: z.literal("kanban_unmanaged_standalone_agent_conversation_session"),
	conversationSessionHostKanbanAgentId: declaredConversationSessionHostKanbanAgentIdSchema,
	nativeConversationSessionId: declaredNativeConversationSessionIdSchema,
});

const declaredNativeConversationSessionIdentitySchema = z.object({
	conversationSessionHostKanbanAgentId: declaredConversationSessionHostKanbanAgentIdSchema,
	nativeConversationSessionId: declaredNativeConversationSessionIdSchema,
});

// 来访实例在原行动者对象上追加的可选键（10d58）：发起方的会话上下文。旧所属实例原样留档、不读它。
export const ORIGIN_ACTOR_CONVERSATION_SESSION_CONTEXT_KEY = "originActorConversationSessionContext";

const declaredOriginActorConversationSessionContextSchema = z.object({
	kanbanTaskConversationSessionId: declaredTaskIdSchema.nullable().optional(),
	nativeConversationSessionIdentity: declaredNativeConversationSessionIdentitySchema.nullable().optional(),
	// 来源实例按发起那一刻自己卡片的主会话绑定判出的角色（主会话可以交接，不能只看会话 id 是否等于卡 id）。
	kanbanTaskConversationSessionRole: z.enum(["main", "side"]).nullable().optional(),
});

export interface ForwardedActorOriginOfLedgerEvent {
	originPersistentKanbanInstanceId: string;
	originKanbanInstanceDisplayName: string | null;
	declaredActor: Record<string, unknown> | null;
}

// actor 是账本里读出的 passthrough 对象（或身份投影保留的建卡行动者）。
export function readForwardedActorOrigin(actorValue: unknown): ForwardedActorOriginOfLedgerEvent | null {
	if (actorValue === null || typeof actorValue !== "object" || Array.isArray(actorValue)) return null;
	const actor = actorValue as Record<string, unknown>;
	if (actor.kanbanActorKind !== "kanban_peer_instance_forwarded_actor") return null;
	const originPersistentKanbanInstanceId = actor.originPersistentKanbanInstanceId;
	if (
		typeof originPersistentKanbanInstanceId !== "string" ||
		!PERSISTENT_KANBAN_INSTANCE_ID_PATTERN.test(originPersistentKanbanInstanceId)
	) {
		return null;
	}
	const declaredActor = actor.actorAsResolvedByOriginKanbanInstance;
	return {
		originPersistentKanbanInstanceId,
		originKanbanInstanceDisplayName:
			typeof actor.originKanbanInstanceDisplayName === "string" ? actor.originKanbanInstanceDisplayName : null,
		declaredActor:
			declaredActor !== null && typeof declaredActor === "object" && !Array.isArray(declaredActor)
				? (declaredActor as Record<string, unknown>)
				: null,
	};
}

// 自述的行动者是卡或独立会话时，给出它在来源实例命名空间里的本机形状引用；形状不合法就是 null。
export function readDeclaredActingWorkUnitInOriginKanbanInstanceNamespace(
	declaredActor: Record<string, unknown> | null,
): InterWorkUnitRelationWorkUnitReference | null {
	if (!declaredActor) return null;
	if (declaredActor.kanbanActorKind === "kanban_board_card_work_unit") {
		const parsed = declaredKanbanBoardCardSchema.safeParse(declaredActor.actingKanbanBoardCardWorkUnit);
		return parsed.success ? parsed.data : null;
	}
	if (declaredActor.kanbanActorKind === "kanban_unmanaged_standalone_agent_conversation_session_work_unit") {
		const parsed = declaredStandaloneSessionSchema.safeParse(declaredActor.actingStandaloneAgentConversationSession);
		return parsed.success ? parsed.data : null;
	}
	return null;
}

export function readDeclaredActingWorkUnitOnOtherKanbanInstanceOfLedgerEvent(
	event: Pick<CommittedInterWorkUnitRelationLedgerEvent, "actor">,
): { workUnit: KanbanWorkUnitOnOtherKanbanInstanceReference; originKanbanInstanceDisplayName: string | null } | null {
	const origin = readForwardedActorOrigin(event.actor);
	if (!origin) return null;
	const inner = readDeclaredActingWorkUnitInOriginKanbanInstanceNamespace(origin.declaredActor);
	if (!inner) return null;
	return {
		workUnit: {
			workUnitType: "kanban_work_unit_on_other_kanban_instance",
			owningPersistentKanbanInstanceId: origin.originPersistentKanbanInstanceId,
			workUnitInOwningKanbanInstanceNamespace: inner,
		},
		originKanbanInstanceDisplayName: origin.originKanbanInstanceDisplayName,
	};
}

export function readDeclaredOriginActorConversationSessionContext(declaredActor: Record<string, unknown> | null): {
	kanbanTaskConversationSessionId: string | null;
	nativeConversationSessionIdentity: AgentConversationSessionIdentityKey | null;
	kanbanTaskConversationSessionRole: "main" | "side" | null;
} | null {
	if (!declaredActor) return null;
	const parsed = declaredOriginActorConversationSessionContextSchema.safeParse(
		declaredActor[ORIGIN_ACTOR_CONVERSATION_SESSION_CONTEXT_KEY],
	);
	if (!parsed.success) return null;
	const kanbanTaskConversationSessionId = parsed.data.kanbanTaskConversationSessionId ?? null;
	const nativeConversationSessionIdentity = parsed.data.nativeConversationSessionIdentity ?? null;
	return kanbanTaskConversationSessionId === null && nativeConversationSessionIdentity === null
		? null
		: {
				kanbanTaskConversationSessionId,
				nativeConversationSessionIdentity,
				kanbanTaskConversationSessionRole: parsed.data.kanbanTaskConversationSessionRole ?? null,
			};
}
