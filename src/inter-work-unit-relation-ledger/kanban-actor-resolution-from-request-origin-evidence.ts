import { isHomeAgentSessionId } from "../core/home-agent-session";
import type {
	AgentConversationSessionIdentityKey,
	KanbanActor,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import {
	type DecodedKanbanCliInvocationEnvironmentActorClaimsRequestHeader,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION,
	NATIVE_CONVERSATION_SESSION_ID_ENVIRONMENT_VARIABLE_NAME_TO_CONVERSATION_SESSION_HOST_KANBAN_AGENT_ID,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import type { TaskMutationIntentWithResolvedActor } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import type { KanbanWebUiPageLoadRequestOriginNonceVerificationStatus } from "./kanban-web-ui-page-load-request-origin-nonce-registry";

// 行动者解析（dd2db §R3 Y-EVENT-7 解析顺序第 2–4 步；第 1 步「进程内显式系统组件」不经请求，调用点直接构造）。
// CLI 声明头（1a.2）与页面加载 nonce（1a.3）都已接入；会话归属登记（第 2 步的原生 id 查登记）在 1b 接入。

export interface KanbanRequestOriginActorEvidence {
	// 仅发消息的服务端入口填入。普通页面 nonce 或正文来源标签均不足以判定为真人。
	messageInitiator?: "verified_browser" | "runtime" | "session_report" | "cockpit_reply";
	// 只在所属运行时验过主持授权后注入，绝不从来访声明推导。
	verifiedChairOperation?: string;
	decodedCliActorClaimsRequestHeader: DecodedKanbanCliInvocationEnvironmentActorClaimsRequestHeader;
	// 1a.3：Web UI 页面加载 nonce 的校验结果。缺省等同 absent（进程内调用、测试）；unknown 在 tRPC 中间件就被拒绝。
	webUiPageLoadRequestOriginNonceVerificationStatus?: KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
	// 仅对端入口上的请求带：来访实例的身份（取自 grant 绑定）与它转述的发起方。带了它就不再看前两项——
	// 那两项指向来访实例的本地状态，在本机解析会误归到撞号的卡。
	peerKanbanInstanceRequestOrigin?: PeerKanbanInstanceRequestOrigin;
}

export interface PeerKanbanInstanceRequestOrigin {
	originPersistentKanbanInstanceId: string;
	originKanbanInstanceDisplayName: string;
	peerKanbanInstanceAccessGrantId: string;
	actorAsResolvedByOriginKanbanInstance: Record<string, unknown> | null;
}

export interface KanbanActorResolutionLookups {
	findKanbanBoardCardIncarnationForActorResolution(
		workspaceId: string,
		taskId: string,
	): Promise<{ taskIncarnationCreatedAtEpochMs: number; workspaceRepositoryPath: string } | null>;
	findWorkspaceIdByRepositoryPathForActorResolution(repositoryPath: string): Promise<string | null>;
}

export interface ResolvedKanbanActorWithEventEnvelopeContext {
	resolvedKanbanActor: KanbanActor;
	actorNativeConversationSessionIdentity: AgentConversationSessionIdentityKey | null;
	actorKanbanTaskConversationSessionId: string | null;
	actorRepositoryIdentityAtEventTime: { workspaceId: string; repositoryPath: string } | null;
	invokingKanbanCliCodeVersion: string | null;
	// 10d58：跨实例转述时补的「发起会话在发起卡里是主会话还是侧会话」（按那一刻卡片的主会话绑定判）。只用于转述，不进账本信封。
	actorKanbanTaskConversationSessionRoleInActingCard?: "main" | "side" | null;
}

function resolveClaimedNativeConversationSessionIdentity(
	claimedEnvironmentVariableValuesByName: Record<string, string>,
): { identity: AgentConversationSessionIdentityKey | null; ambiguousVariableNames: string[] } {
	const claimedIdentities = Object.entries(
		NATIVE_CONVERSATION_SESSION_ID_ENVIRONMENT_VARIABLE_NAME_TO_CONVERSATION_SESSION_HOST_KANBAN_AGENT_ID,
	).flatMap(([variableName, conversationSessionHostKanbanAgentId]) => {
		const nativeConversationSessionId = claimedEnvironmentVariableValuesByName[variableName];
		return nativeConversationSessionId
			? [{ variableName, identity: { conversationSessionHostKanbanAgentId, nativeConversationSessionId } }]
			: [];
	});
	if (claimedIdentities.length === 1) {
		return { identity: claimedIdentities[0]?.identity ?? null, ambiguousVariableNames: [] };
	}
	// 嵌套 harness（例如 Codex 的工具 shell 里再起 Claude）会同时继承多个变量，无法判定最内层是谁。
	// EXPERIMENT_NODE: 多个原生会话变量并存时是否可按 harness 嵌套常见顺序推断最内层；当前一律判为无法解析。
	return {
		identity: null,
		ambiguousVariableNames:
			claimedIdentities.length > 1 ? claimedIdentities.map((claimed) => claimed.variableName) : [],
	};
}

export async function resolveKanbanActorFromRequestOriginEvidence(
	evidence: KanbanRequestOriginActorEvidence,
	lookups: KanbanActorResolutionLookups,
): Promise<ResolvedKanbanActorWithEventEnvelopeContext> {
	const decoded = evidence.decodedCliActorClaimsRequestHeader;
	const emptyContext = {
		actorNativeConversationSessionIdentity: null,
		actorKanbanTaskConversationSessionId: null,
		actorRepositoryIdentityAtEventTime: null,
		invokingKanbanCliCodeVersion: null,
	};
	if (evidence.verifiedChairOperation)
		return {
			...emptyContext,
			resolvedKanbanActor: {
				kanbanActorKind: "kanban_runtime_system_component",
				kanbanRuntimeSystemComponentName: "chief_of_staff",
			},
		};
	if (evidence.peerKanbanInstanceRequestOrigin) {
		return {
			...emptyContext,
			resolvedKanbanActor: {
				kanbanActorKind: "kanban_peer_instance_forwarded_actor",
				...evidence.peerKanbanInstanceRequestOrigin,
			},
		};
	}
	if (decoded.cliActorClaimsRequestHeaderStatus === "absent") {
		// CLI 声明头优先于 nonce，且永远不记为用户（Y-EVENT-7）。没有声明头时才看 nonce：nonce 只证明请求来自页面，
		// 所以这里只给「来自页面、未标注发起方」；saveState 的逐卡标注在漏斗里按 occurrence 细化为手势或自动流转。
		if (evidence.webUiPageLoadRequestOriginNonceVerificationStatus === "verified") {
			return {
				...emptyContext,
				resolvedKanbanActor: {
					kanbanActorKind:
						"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation",
				},
			};
		}
		return {
			...emptyContext,
			resolvedKanbanActor: {
				kanbanActorKind: "direct_runtime_trpc_caller_without_cli_actor_header_or_web_ui_page_load_nonce",
			},
		};
	}
	if (decoded.cliActorClaimsRequestHeaderStatus === "present_but_malformed") {
		return {
			...emptyContext,
			resolvedKanbanActor: {
				kanbanActorKind: "unresolved_actor",
				unresolvedActorReason: "kanban_cli_invocation_environment_actor_claims_request_header_malformed",
			},
		};
	}

	const claims = decoded.claims;
	const claimed = claims.claimedEnvironmentVariableValuesByName;
	const nativeSession = resolveClaimedNativeConversationSessionIdentity(claimed);
	const cliContext = {
		...emptyContext,
		actorNativeConversationSessionIdentity: nativeSession.identity,
		actorKanbanTaskConversationSessionId: claimed.KANBAN_TASK_CONVERSATION_SESSION_ID ?? null,
		invokingKanbanCliCodeVersion: claims.invokingKanbanCliCodeVersion,
	};
	const claimedKanbanTaskId = claimed.KANBAN_TASK_ID;

	if (claimedKanbanTaskId && isHomeAgentSessionId(claimedKanbanTaskId)) {
		return {
			...cliContext,
			resolvedKanbanActor: {
				kanbanActorKind: "kanban_home_sidebar_agent_session_not_a_work_unit",
				homeSidebarAgentSessionId: claimedKanbanTaskId,
			},
		};
	}

	if (claimedKanbanTaskId) {
		const claimedWorkspaceId =
			claimed.KANBAN_HOOK_WORKSPACE_ID ??
			(claimed.KANBAN_PROJECT_PATH
				? await lookups.findWorkspaceIdByRepositoryPathForActorResolution(claimed.KANBAN_PROJECT_PATH)
				: null);
		const actingCard = claimedWorkspaceId
			? await lookups.findKanbanBoardCardIncarnationForActorResolution(claimedWorkspaceId, claimedKanbanTaskId)
			: null;
		if (!claimedWorkspaceId || !actingCard) {
			return {
				...cliContext,
				resolvedKanbanActor: {
					kanbanActorKind: "unresolved_actor",
					unresolvedActorReason: claimedWorkspaceId
						? "claimed_kanban_task_id_not_found_on_claimed_workspace_board"
						: "claimed_kanban_task_id_without_resolvable_workspace",
				},
			};
		}
		return {
			...cliContext,
			actorRepositoryIdentityAtEventTime: {
				workspaceId: claimedWorkspaceId,
				repositoryPath: actingCard.workspaceRepositoryPath,
			},
			resolvedKanbanActor: {
				kanbanActorKind: "kanban_board_card_work_unit",
				actingKanbanBoardCardWorkUnit: {
					workUnitType: "kanban_board_card",
					workspaceId: claimedWorkspaceId,
					taskId: claimedKanbanTaskId,
					taskIncarnationCreatedAtEpochMs: actingCard.taskIncarnationCreatedAtEpochMs,
				},
			},
		};
	}

	if (nativeSession.identity) {
		// EXPERIMENT_NODE: 1a.4 接入会话归属登记后，先按事件时刻查登记（手动 resume 的卡片会话归卡片），查不到才是独立会话。
		return {
			...cliContext,
			resolvedKanbanActor: {
				kanbanActorKind: "kanban_unmanaged_standalone_agent_conversation_session_work_unit",
				actingStandaloneAgentConversationSession: {
					workUnitType: "kanban_unmanaged_standalone_agent_conversation_session",
					...nativeSession.identity,
				},
			},
		};
	}

	if (nativeSession.ambiguousVariableNames.length > 0) {
		return {
			...cliContext,
			resolvedKanbanActor: {
				kanbanActorKind: "unresolved_actor",
				unresolvedActorReason: `multiple_native_conversation_session_environment_variables_claimed:${nativeSession.ambiguousVariableNames.join(",")}`,
			},
		};
	}

	return {
		...cliContext,
		resolvedKanbanActor: {
			kanbanActorKind: "kanban_cli_invocation_without_task_or_session_environment",
			missingEnvironmentVariableNames:
				KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION.filter(
					(variableName) => !claimed[variableName],
				),
		},
	};
}

export function buildTaskMutationIntentFromResolvedKanbanActor(
	taskMutationIntentKind: string,
	resolved: ResolvedKanbanActorWithEventEnvelopeContext,
	extras: Pick<TaskMutationIntentWithResolvedActor, "idempotencyKey"> = {},
): TaskMutationIntentWithResolvedActor {
	return {
		taskMutationIntentKind,
		resolvedKanbanActor: resolved.resolvedKanbanActor,
		actorNativeConversationSessionIdentity: resolved.actorNativeConversationSessionIdentity,
		actorKanbanTaskConversationSessionId: resolved.actorKanbanTaskConversationSessionId,
		actorRepositoryIdentityAtEventTime: resolved.actorRepositoryIdentityAtEventTime,
		invokingKanbanCliCodeVersion: resolved.invokingKanbanCliCodeVersion,
		idempotencyKey: extras.idempotencyKey ?? null,
	};
}
