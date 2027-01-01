import { z } from "zod";
import type { ManagedTaskPromptDeliveryMessageType, MessageProvenance } from "../core/api-contract";
import { mapKanbanActorToTaskCreator } from "../core/task-creation-origin-contract";
import type { KanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import type { KanbanBoardCardIdentityProjection } from "../inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import { findLiveKanbanBoardCardIdentityProjectionByWorkspaceAndTaskId } from "../inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import { readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture } from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { computeSha256HexOfUtf8Text } from "../inter-work-unit-relation-ledger/workspace-board-task-mutation-occurrence-diff";
import {
	IMAGE_PROMPT_HEADER,
	isGeneratedTaskForm,
	readinessSuffix,
	trialSuffix,
	workspaceTaskBody,
} from "../user-intent-records/programmatic-message-markers";

type Purpose = ManagedTaskPromptDeliveryMessageType;
type Actor = MessageProvenance["initiator"];

const sourceCard = z.object({
	workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
	taskId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
	taskIncarnationCreatedAtEpochMs: z.number().nonnegative(),
});

export function runtimeMessageProvenance(purpose: Purpose, method: MessageProvenance["method"]): MessageProvenance {
	return {
		author:
			purpose === "session_startup" || purpose === "human_message" || purpose === "prompt_library"
				? "unknown"
				: "programmatic",
		initiator: "programmatic",
		method,
		purpose,
		evidence: "runtime",
	};
}

function originalTaskSpan(text: string, fingerprint: string) {
	const body = workspaceTaskBody(text) ?? text;
	const offset = text.lastIndexOf(body);
	if (!body || offset < 0) return;
	// 先核对完整题面。原题里可以有用户手写的 /plan 和复核示例，只按指纹认定边界。
	const ends = new Set([body.length]);
	for (const suffix of [readinessSuffix, trialSuffix]) {
		let last = -1;
		for (const match of body.matchAll(new RegExp(suffix, "giu"))) last = match.index;
		if (last > 0) ends.add(last);
	}
	const starts = new Set([
		0,
		/^\/plan\s+/u.exec(body)?.[0].length ?? 0,
		IMAGE_PROMPT_HEADER.exec(body)?.[0].length ?? 0,
	]);
	for (const start of starts)
		for (const end of ends) {
			if (start >= end) continue;
			const task = body.slice(start, end);
			if (computeSha256HexOfUtf8Text(JSON.stringify(task)) === fingerprint) {
				if (isGeneratedTaskForm(task)) return;
				return { start: offset + start, end: offset + end };
			}
		}
}

/** 原始题面与创建者必须来自同一代卡。工作区前言和启动前复核追加的文字不继承创建者身份。 */
export function startupProvenance(
	text: string,
	identity: KanbanBoardCardIdentityProjection,
): MessageProvenance | undefined {
	const actor = identity.creationActor;
	const fields = identity.fieldValueSha256ByFieldNameAtCreation;
	if (
		!actor ||
		!fields?.prompt ||
		fields.independentTaskCreationProvenance ||
		identity.creationEventEnvelope?.taskCreationRecord?.sourceRequest?.kind === "independent_task_form_input"
	)
		return;
	const creator = mapKanbanActorToTaskCreator(actor);
	if (creator.declaredByOtherKanbanInstanceUnverified || creator.creatorCategory === "undeterminable") return;
	const author =
		creator.creatorCategory === "human_user"
			? "human"
			: creator.creatorCategory === "agent"
				? "agent"
				: "programmatic";
	const task = originalTaskSpan(text, fields.prompt);
	if (!task) return;
	const segments: NonNullable<MessageProvenance["segments"]> = [];
	if (task.start) segments.push({ start: 0, end: task.start, author: "programmatic" });
	segments.push({ ...task, author });
	if (task.end < text.length) segments.push({ start: task.end, end: text.length, author: "programmatic" });
	const card =
		actor.kanbanActorKind === "kanban_board_card_work_unit" ? actor.actingKanbanBoardCardWorkUnit : undefined;
	return {
		author: segments.length > 1 && author !== "programmatic" ? "mixed" : author,
		initiator: "programmatic",
		method: "session_startup",
		evidence: "task_creation",
		purpose: "session_startup",
		...(card
			? {
					source: {
						taskId: card.taskId,
						workspaceId: card.workspaceId,
						taskCreatedAt: card.taskIncarnationCreatedAtEpochMs,
						sessionId: identity.creationEventEnvelope?.actorKanbanTaskConversationSessionId ?? undefined,
					},
				}
			: {}),
		...(segments.length > 1 && author !== "programmatic" ? { segments } : {}),
	};
}

export async function resolveStartupRegistration(workspaceId: string, taskId: string, text: string) {
	return await readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture(({ projectionState }) => {
		const identity = findLiveKanbanBoardCardIdentityProjectionByWorkspaceAndTaskId(
			projectionState.kanbanBoardCardIdentityProjectionState,
			workspaceId,
			taskId,
		);
		if (!identity) return;
		return {
			targetTaskCreatedAt: identity.kanbanBoardCard.taskIncarnationCreatedAtEpochMs,
			provenance: startupProvenance(text, identity),
		};
	}).catch(() => undefined);
}

/** 身份取自服务端请求上下文。正文、source 和展示标签均不能把一次发起升级为真人撰写。 */
export async function resolveDeliveryProvenance(
	evidence: KanbanRequestOriginActorEvidence,
	method: "immediate" | "after_agent_turn",
	purpose: Purpose,
	composed = false,
): Promise<MessageProvenance> {
	// 驾驶舱回包可能含原题、推荐、选择、标注或自由输入，不能把整段模板认作真人原话。
	if (evidence.messageInitiator === "cockpit_reply")
		return { ...runtimeMessageProvenance("user_decision_answer", method), author: "unknown" };
	if (evidence.messageInitiator === "runtime") return runtimeMessageProvenance(purpose, method);
	const intent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
		taskMutationIntentKind: "task_message_delivery_requested_into_task_conversation_session",
		kanbanRequestOriginActorEvidence: evidence,
	}).catch(() => null);
	const actor = intent?.resolvedKanbanActor;
	const peer = evidence.peerKanbanInstanceRequestOrigin;
	const creator = mapKanbanActorToTaskCreator(actor ?? null);
	const initiator: Actor =
		creator.creatorCategory === "agent"
			? "agent"
			: creator.creatorCategory === "kanban_system_on_behalf"
				? "programmatic"
				: !peer &&
						evidence.messageInitiator === "verified_browser" &&
						evidence.decodedCliActorClaimsRequestHeader.cliActorClaimsRequestHeaderStatus === "absent" &&
						evidence.webUiPageLoadRequestOriginNonceVerificationStatus === "verified"
					? "human"
					: "unknown";
	const forwarded =
		creator.creatorCategory === "agent" && peer
			? sourceCard.safeParse(peer.actorAsResolvedByOriginKanbanInstance?.actingKanbanBoardCardWorkUnit)
			: undefined;
	const task =
		actor?.kanbanActorKind === "kanban_board_card_work_unit"
			? actor.actingKanbanBoardCardWorkUnit
			: forwarded?.success
				? forwarded.data
				: null;
	const source: MessageProvenance["source"] = {
		...(peer ? { instanceId: peer.originPersistentKanbanInstanceId } : {}),
		...(task
			? { workspaceId: task.workspaceId, taskId: task.taskId, taskCreatedAt: task.taskIncarnationCreatedAtEpochMs }
			: {}),
		...(intent?.actorKanbanTaskConversationSessionId
			? { sessionId: intent.actorKanbanTaskConversationSessionId }
			: {}),
	};
	const author =
		initiator === "human"
			? purpose === "human_message" && !composed
				? "human"
				: purpose === "task_action" || purpose === "system_continuation"
					? "programmatic"
					: "unknown"
			: initiator;
	return {
		author,
		initiator,
		method,
		purpose,
		evidence: peer
			? "forwarded"
			: initiator === "human"
				? "verified_browser"
				: initiator === "agent"
					? "resolved_agent"
					: initiator === "programmatic"
						? "runtime"
						: "missing",
		...(Object.keys(source).length ? { source } : {}),
	};
}
