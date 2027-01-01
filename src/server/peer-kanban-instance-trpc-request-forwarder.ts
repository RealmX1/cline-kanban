import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { TRPC_ERROR_CODES_BY_KEY } from "@trpc/server/rpc";
import type { TaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
import {
	runtimeTaskChatSendRequestSchema,
	runtimeTaskConversationHistoryMessageBodiesRequestSchema,
	runtimeTaskConversationHistoryMessageBodiesResponseSchema,
	runtimeTaskConversationHistoryPageRequestSchema,
	runtimeTaskConversationHistoryPageResponseSchema,
} from "../core/api-contract";
import type { KanbanBoardCardWorkUnitQualifiedReference } from "../core/inter-work-unit-relation-ledger-event-contract";
import {
	KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
	webUiBoardMutationInitiatorSchema,
} from "../core/kanban-web-ui-page-load-request-origin-nonce";
import { OUTBOUND_MESSAGE_ID_HEADER, OUTBOUND_MESSAGE_WARNING_HEADER } from "../core/outbound-task-message-headers";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-access-contract";
import {
	encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue,
	KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME,
} from "../core/peer-kanban-instance-forwarded-request-origin-actor";
import {
	isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId,
	PEER_HANDOVER_BROWSER_HEADER,
	PEER_PUBLIC_MAIN_BROWSER_HEADER,
	resolvePeerKanbanInstanceIngressProcedureClassification,
} from "../core/peer-kanban-instance-ingress-procedure-classification";
import {
	peerKanbanInstanceOriginatedTaskMessageDeliveryRequestSchema,
	peerKanbanInstanceOriginatedTaskMessageStatusRequestSchema,
} from "../core/peer-kanban-instance-originated-task-message-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	PeerKanbanInstanceWorkspaceIdRewriteRejectedError,
	qualifyBareWorkspaceIdsFromOwningKanbanInstance,
	rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance,
} from "../core/peer-kanban-instance-workspace-id-json-rewriting";
import {
	isIncompatibleGitAction,
	isRetiredAutoReviewCompletion,
	LEGACY_GIT_ACTION_MESSAGE,
	RETIRED_AUTO_REVIEW_DONE_MESSAGE,
} from "../core/retired-auto-review";
import {
	relocateTaskCreationOriginFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace,
	taskCreationOriginSchema,
} from "../core/task-creation-origin-contract";
import {
	type DirectlyRelatedTaskPreviewEntry,
	getDirectlyRelatedTaskPreviewPageResponseSchema,
} from "../core/work-unit-relation-read-api-contract";
import { recordNetworkEvent } from "../diagnostics/network-usage";
import type { ResolvedKanbanActorWithEventEnvelopeContext } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import type { KanbanWebUiPageLoadRequestOriginNonceVerificationStatus } from "../inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
import { ORIGIN_ACTOR_CONVERSATION_SESSION_CONTEXT_KEY } from "../inter-work-unit-relation-ledger/other-kanban-instance-declared-work-unit-reading";
import type { TaskCardCreationOnOtherKanbanInstanceConfirmation } from "../inter-work-unit-relation-ledger/task-card-creation-on-other-kanban-instance-confirmed-event-recording";
import { describeKanbanActorForWebUiBoardMutationInitiator } from "../inter-work-unit-relation-ledger/web-ui-board-mutation-initiator-annotation-pairing-with-board-diff-occurrences";
import {
	applyReceipt,
	reconcileOutboundMessage,
} from "../peer-kanban-instance-access/outbound-task-message-reconciliation";
import {
	createOutboundMessage,
	createOutboundRecorder,
	digest,
	markUnknown,
	type OutboundMessage,
	sameIntent,
	sameKey,
} from "../peer-kanban-instance-access/outbound-task-messages";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	type PairedPeerKanbanInstanceRecordWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	buildPeerKanbanInstanceIngressAuthorizationHeaderValue,
	classifyPeerKanbanInstanceIngressRequestFailure,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import {
	createPeerKanbanInstanceIngressFetch,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import type { PeerKanbanInstanceLastReadTokenUsageStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
import type { PeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import type { PeerVisualizationContent } from "../task-visualization-artifacts/peer-visualization-content";

// 聚合方的 tRPC 转发：浏览器与 CLI 带着限定项目 ID（<实例>~<workspaceId>）发来的请求，由本机 runtime 代为
// 发往所属实例的对端入口，再把响应交还。所属实例保存权威状态并执行写操作，本机不解释业务内容。
//
// 转发前在本机完成的事：
// - 只转发分类表里作用域为 workspace 的 procedure；一个 batch 里只要有一个不可转发，整个请求拒绝
//   （客户端用 splitLink 把不可转发的 procedure 分到无 scope 的客户端，正常不会混进来）。
// - 页面 nonce 在本机校验；本机不认识的 nonce 按与本机请求相同的方式拒绝，让页面重取后重试。
//   nonce 与 CLI 声明头都不随请求发往所属实例（它们只在本机有意义）。
// - 请求里的项目 ID 限定 → 裸；属于别的实例或本机的 ID 直接拒绝。响应里的项目 ID 裸 → 限定。
// 只有读请求（GET）、且只在连接没能建立时，自动重试一次；超时不重试。写请求结果不明时不重发，
// 明确报「结果未确认」，由调用方按原幂等键向所属实例对账。
// 读到的整板（workspace.getState）记进「上次读到的看板」缓存，所属实例离线时 CLI 据此回落；
// 所属实例拒绝访问令牌时删掉这个实例的缓存。

const MAXIMUM_FORWARDED_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
// 两个超时都短于本机 CLI 自己的 tRPC 预算（28 秒）：让调用方先拿到这里给出的明确结论，
// 而不是先被自己的超时打断、只剩一句笼统的 aborted。
const FORWARDED_READ_REQUEST_TIMEOUT_MS = 20_000;
const FORWARDED_WRITE_REQUEST_TIMEOUT_MS = 25_000;

const CONNECTION_ESTABLISHMENT_FAILURE_CODES = new Set([
	"ECONNREFUSED",
	"ECONNRESET",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"UND_ERR_CONNECT_TIMEOUT",
]);

function isConnectionEstablishmentFailure(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 8 && current !== null && typeof current === "object"; depth += 1) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && CONNECTION_ESTABLISHMENT_FAILURE_CODES.has(code)) return true;
		// Node 连接 localhost 双栈（::1 / 127.0.0.1）均失败时会抛出 AggregateError，子错误在 errors 数组里。
		const subErrors = (current as { errors?: unknown }).errors;
		if (Array.isArray(subErrors)) {
			for (const sub of subErrors) {
				const subCode = typeof sub === "object" && sub !== null ? (sub as { code?: unknown }).code : undefined;
				if (typeof subCode === "string" && CONNECTION_ESTABLISHMENT_FAILURE_CODES.has(subCode)) return true;
			}
		}
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

function isRequestTimeoutError(error: unknown): boolean {
	const name = typeof error === "object" && error !== null ? (error as { name?: unknown }).name : null;
	return name === "TimeoutError" || name === "AbortError";
}
const TRPC_PATH_PREFIX = "/api/trpc/";
const WORKSPACE_STATE_READ_PROCEDURE_PATH = "workspace.getState";
const TASK_CONVERSATION_HISTORY_PAGE_PROCEDURE_PATH = "runtime.getTaskConversationHistoryPage";
const TASK_CONVERSATION_HISTORY_MESSAGE_BODIES_PROCEDURE_PATH = "runtime.getTaskConversationHistoryMessageBodies";

function recordForwardedTaskConversationHistoryReads(
	store: TaskConversationHistoryCacheStore,
	input: {
		qualifiedWorkspaceId: string;
		procedurePaths: string[];
		isBatch: boolean;
		method: string;
		parsedQueryInput: unknown;
		parsedBody: unknown;
		qualifiedResponse: unknown;
		purgeGenerationAtRequestStart: number;
		requestOrderWatermark: number;
	},
): void {
	const rawInputs = input.method === "POST" ? input.parsedBody : input.parsedQueryInput;
	input.procedurePaths.forEach((path, index) => {
		if (
			path !== TASK_CONVERSATION_HISTORY_PAGE_PROCEDURE_PATH &&
			path !== TASK_CONVERSATION_HISTORY_MESSAGE_BODIES_PROCEDURE_PATH
		) {
			return;
		}
		const data = readSuccessfulResultData(readEnvelopeAt(input.qualifiedResponse, input.isBatch, index));
		if (typeof data !== "object" || data === null) return;
		const procedureInput = readProcedureInputAt(rawInputs, input.isBatch, index);
		if (path === TASK_CONVERSATION_HISTORY_PAGE_PROCEDURE_PATH) {
			const parsedReq = runtimeTaskConversationHistoryPageRequestSchema.safeParse(procedureInput);
			const parsedRes = runtimeTaskConversationHistoryPageResponseSchema.safeParse(data);
			if (!parsedReq.success || !parsedRes.success) return;
			store.mergeHistoryPage(
				{
					workspaceId: input.qualifiedWorkspaceId,
					workspaceTaskId: parsedReq.data.workspaceTaskId,
					taskConversationSessionId: parsedReq.data.taskConversationSessionId,
					taskIncarnationCreatedAtEpochMs: parsedRes.data.taskIncarnationCreatedAtEpochMs ?? null,
				},
				parsedReq.data,
				parsedRes.data,
				input.purgeGenerationAtRequestStart,
				input.requestOrderWatermark,
			);
			return;
		}
		const parsedReq = runtimeTaskConversationHistoryMessageBodiesRequestSchema.safeParse(procedureInput);
		const parsedRes = runtimeTaskConversationHistoryMessageBodiesResponseSchema.safeParse(data);
		if (!parsedReq.success || !parsedRes.success) return;
		store.mergeMessageBodies(
			{
				workspaceId: input.qualifiedWorkspaceId,
				workspaceTaskId: parsedReq.data.workspaceTaskId,
				taskConversationSessionId: parsedReq.data.taskConversationSessionId,
				taskIncarnationCreatedAtEpochMs: null,
			},
			parsedReq.data,
			parsedRes.data,
			input.purgeGenerationAtRequestStart,
		);
	});
}

function recordForwardedWorkspaceStateReads(
	store: PeerKanbanInstanceLastReadWorkspaceBoardStore,
	input: {
		qualifiedWorkspaceId: string;
		procedurePaths: string[];
		isBatch: boolean;
		qualifiedResponse: unknown;
		purgeGenerationAtRequestStart: number;
	},
): void {
	input.procedurePaths.forEach((path, index) => {
		if (path !== WORKSPACE_STATE_READ_PROCEDURE_PATH) return;
		const envelope = input.isBatch
			? Array.isArray(input.qualifiedResponse)
				? input.qualifiedResponse[index]
				: undefined
			: input.qualifiedResponse;
		// 只认成功的结果；错误信封没有 result。
		const data =
			typeof envelope === "object" && envelope !== null
				? (envelope as { result?: { data?: unknown } }).result?.data
				: undefined;
		if (typeof data === "object" && data !== null) {
			store.record(input.qualifiedWorkspaceId, data, input.purgeGenerationAtRequestStart);
		}
	});
}

// 10d58：跨实例建卡的两个确认来源（建卡应答、按原幂等键查到的结果），以及需要在本机改写「读取方」的任务创始来源。
const PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH = "workspace.createBacklogTaskCardForPeerInstance";
const PEER_BACKLOG_TASK_CREATION_STATUS_PROCEDURE_PATH = "workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus";
const TASK_CREATION_ORIGIN_PROCEDURE_PATH = "workUnit.getTaskCreationOrigin";
const DIRECTLY_RELATED_TASK_PREVIEW_PAGE_PROCEDURE_PATH = "workUnit.getDirectlyRelatedTaskPreviewPage";
const TASK_LONG_RUNNING_PROGRESS_SNAPSHOT_PROCEDURE_PATH = "runtime.getTaskLongRunningProgressSnapshot";

function readObjectField(value: unknown, fieldName: string): unknown {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)[fieldName]
		: undefined;
}

// tRPC 的 batch 请求体 / input 是 `{ "<序号>": input }`，单发就是 input 本身。
function readProcedureInputAt(parsedInput: unknown, isBatch: boolean, index: number): unknown {
	return isBatch ? readObjectField(parsedInput, String(index)) : parsedInput;
}

function readEnvelopeAt(response: unknown, isBatch: boolean, index: number): unknown {
	return isBatch ? (Array.isArray(response) ? response[index] : undefined) : response;
}

// 只认成功的结果；错误信封没有 result。
function readSuccessfulResultData(envelope: unknown): unknown {
	return readObjectField(readObjectField(envelope, "result"), "data");
}

// 浏览器在远端项目里建卡时带的发起方标注：页面 nonce 已在本机校验通过、且本机解析只到「来自页面、缺标注」时，
// 才细化成用户手势再转述（与本机建卡同一条规则；CLI 声明头仍然优先）。转述头是整个 HTTP 请求共用的，
// 所以只在这一批全部是建卡、且每一项都带同一个标注时才细化；混进别的写操作或标注不一致时保持「缺标注」。
function refineLocalRequestOriginActorWithWebUiBoardMutationInitiatorOfPeerBacklogTaskCreation(
	resolved: ResolvedKanbanActorWithEventEnvelopeContext,
	input: {
		procedurePaths: string[];
		isBatch: boolean;
		parsedBody: unknown;
		nonceVerificationStatus: KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
	},
): ResolvedKanbanActorWithEventEnvelopeContext {
	if (
		input.nonceVerificationStatus !== "verified" ||
		resolved.resolvedKanbanActor.kanbanActorKind !==
			"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation"
	) {
		return resolved;
	}
	if (
		input.procedurePaths.length === 0 ||
		input.procedurePaths.some((procedurePath) => procedurePath !== PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH)
	) {
		return resolved;
	}
	const initiators = input.procedurePaths.map((_procedurePath, index) =>
		webUiBoardMutationInitiatorSchema.safeParse(
			readObjectField(
				readProcedureInputAt(input.parsedBody, input.isBatch, index),
				"boardMutationInitiatorOfNewBacklogTaskCard",
			),
		),
	);
	const [firstInitiator] = initiators;
	if (
		!firstInitiator?.success ||
		initiators.some((initiator) => !initiator.success || initiator.data !== firstInitiator.data)
	) {
		return resolved;
	}
	return { ...resolved, resolvedKanbanActor: describeKanbanActorForWebUiBoardMutationInitiator(firstInitiator.data) };
}

// 跨实例建卡的原发起方：在转发建卡请求那一刻按「所属实例 + 项目 + 幂等键」记下（先到者为准）。之后无论是同键重试的
// 应答还是按原键查到的结果，反向确认事件都记在原发起方名下，不记在补查者名下。只在本进程内存里保留：runtime 重启后
// 按原键查到的结果不再补记（宁可少一条关系，也不记错人）；同键重试的建卡应答仍记在重试方名下，因为它带着同一个建卡意图。
const ORIGINAL_REQUEST_ORIGIN_ACTOR_OF_PEER_BACKLOG_TASK_CREATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ORIGINAL_REQUEST_ORIGIN_ACTOR_OF_PEER_BACKLOG_TASK_CREATION_MAXIMUM_ENTRIES = 2_000;
const originalRequestOriginActorOfPeerBacklogTaskCreationByKey = new Map<
	string,
	{ actor: ResolvedKanbanActorWithEventEnvelopeContext; recordedAtEpochMs: number }
>();

function buildPeerBacklogTaskCreationOriginalActorKey(input: {
	owningPersistentKanbanInstanceId: string;
	workspaceIdOnOwningKanbanInstance: string;
	idempotencyKey: string;
}): string {
	return JSON.stringify([
		input.owningPersistentKanbanInstanceId,
		input.workspaceIdOnOwningKanbanInstance,
		input.idempotencyKey,
	]);
}

function rememberOriginalRequestOriginActorOfPeerBacklogTaskCreation(
	key: string,
	actor: ResolvedKanbanActorWithEventEnvelopeContext,
	nowEpochMs: number,
): void {
	for (const [existingKey, entry] of originalRequestOriginActorOfPeerBacklogTaskCreationByKey) {
		if (
			nowEpochMs - entry.recordedAtEpochMs <=
			ORIGINAL_REQUEST_ORIGIN_ACTOR_OF_PEER_BACKLOG_TASK_CREATION_RETENTION_MS
		)
			break;
		originalRequestOriginActorOfPeerBacklogTaskCreationByKey.delete(existingKey);
	}
	if (originalRequestOriginActorOfPeerBacklogTaskCreationByKey.has(key)) return;
	originalRequestOriginActorOfPeerBacklogTaskCreationByKey.set(key, { actor, recordedAtEpochMs: nowEpochMs });
	while (
		originalRequestOriginActorOfPeerBacklogTaskCreationByKey.size >
		ORIGINAL_REQUEST_ORIGIN_ACTOR_OF_PEER_BACKLOG_TASK_CREATION_MAXIMUM_ENTRIES
	) {
		const oldestKey = originalRequestOriginActorOfPeerBacklogTaskCreationByKey.keys().next().value;
		if (oldestKey === undefined) break;
		originalRequestOriginActorOfPeerBacklogTaskCreationByKey.delete(oldestKey);
	}
}

function readPeerBacklogTaskCreationIdempotencyKeys(input: {
	procedurePaths: string[];
	isBatch: boolean;
	parsedBody: unknown;
}): string[] {
	return input.procedurePaths.flatMap((procedurePath, index) => {
		if (procedurePath !== PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH) return [];
		const idempotencyKey = readObjectField(
			readProcedureInputAt(input.parsedBody, input.isBatch, index),
			"idempotencyKey",
		);
		return typeof idempotencyKey === "string" ? [idempotencyKey] : [];
	});
}

// 转述给所属实例的发起方：本机解析出的行动者 + 10d58 起追加的会话上下文（旧所属实例原样留档、不读它）。
function buildForwardedRequestOriginActorDeclaration(
	resolved: ResolvedKanbanActorWithEventEnvelopeContext | null,
): unknown {
	if (!resolved) return null;
	const sessionContext =
		resolved.actorKanbanTaskConversationSessionId !== null || resolved.actorNativeConversationSessionIdentity !== null
			? {
					kanbanTaskConversationSessionId: resolved.actorKanbanTaskConversationSessionId,
					nativeConversationSessionIdentity: resolved.actorNativeConversationSessionIdentity,
					...(resolved.actorKanbanTaskConversationSessionRoleInActingCard
						? { kanbanTaskConversationSessionRole: resolved.actorKanbanTaskConversationSessionRoleInActingCard }
						: {}),
				}
			: null;
	return sessionContext
		? { ...resolved.resolvedKanbanActor, [ORIGIN_ACTOR_CONVERSATION_SESSION_CONTEXT_KEY]: sessionContext }
		: resolved.resolvedKanbanActor;
}

function collectPeerBacklogTaskCreationConfirmations(input: {
	procedurePaths: string[];
	isBatch: boolean;
	upstreamJson: unknown;
	parsedBody: unknown;
	parsedQueryInput: unknown;
}): Array<{
	procedurePath: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	idempotencyKey: string | null;
}> {
	return input.procedurePaths.flatMap((procedurePath, index) => {
		if (
			procedurePath !== PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH &&
			procedurePath !== PEER_BACKLOG_TASK_CREATION_STATUS_PROCEDURE_PATH
		) {
			return [];
		}
		const data = readSuccessfulResultData(readEnvelopeAt(input.upstreamJson, input.isBatch, index));
		const confirmed =
			procedurePath === PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH
				? readObjectField(data, "ok") === true
				: readObjectField(data, "found") === true;
		const taskId = readObjectField(data, "taskId");
		const taskIncarnationCreatedAtEpochMs = readObjectField(data, "taskIncarnationCreatedAtEpochMs");
		if (!confirmed || typeof taskId !== "string" || typeof taskIncarnationCreatedAtEpochMs !== "number") return [];
		const idempotencyKey = readObjectField(
			readProcedureInputAt(
				procedurePath === PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH ? input.parsedBody : input.parsedQueryInput,
				input.isBatch,
				index,
			),
			"idempotencyKey",
		);
		return [
			{
				procedurePath,
				taskId,
				taskIncarnationCreatedAtEpochMs,
				idempotencyKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
			},
		];
	});
}

// 任务创始来源：把应答换算到本机命名空间（所属实例的本机引用 → 另一实例上的工作单元，指向本机的 → 本机引用），
// 「读取方」改成本机，界面据此显示「本机」。换算只在这里做一次（见 relocate… 的说明）；迁移来历与 subjectKanbanBoardCard
// 原样保留。应答不合契约时原样交还，由调用方按「暂不可读」处理。
function rewriteTaskCreationOriginResultsRelativeToLocalKanbanInstance(input: {
	procedurePaths: string[];
	isBatch: boolean;
	qualifiedResponse: unknown;
	owningPersistentKanbanInstanceId: string;
	localPersistentKanbanInstanceId: string;
}): unknown {
	const rewriteEnvelope = (envelope: unknown): unknown => {
		const data = readSuccessfulResultData(envelope);
		if (typeof data !== "object" || data === null) return envelope;
		const origin = taskCreationOriginSchema.safeParse(readObjectField(data, "taskCreationOrigin"));
		if (!origin.success) return envelope;
		const result = readObjectField(envelope, "result") as Record<string, unknown>;
		return {
			...(envelope as Record<string, unknown>),
			result: {
				...result,
				data: {
					...(data as Record<string, unknown>),
					taskCreationOrigin: relocateTaskCreationOriginFromSourceKanbanInstanceIntoLocalKanbanInstanceNamespace(
						origin.data,
						{
							sourcePersistentKanbanInstanceId: input.owningPersistentKanbanInstanceId,
							localPersistentKanbanInstanceId: input.localPersistentKanbanInstanceId,
						},
					),
					readerPersistentKanbanInstanceId: input.localPersistentKanbanInstanceId,
				},
			},
		};
	};
	if (!input.isBatch) {
		return input.procedurePaths[0] === TASK_CREATION_ORIGIN_PROCEDURE_PATH
			? rewriteEnvelope(input.qualifiedResponse)
			: input.qualifiedResponse;
	}
	if (!Array.isArray(input.qualifiedResponse)) return input.qualifiedResponse;
	return input.qualifiedResponse.map((envelope, index) =>
		input.procedurePaths[index] === TASK_CREATION_ORIGIN_PROCEDURE_PATH ? rewriteEnvelope(envelope) : envelope,
	);
}

// 直接关联任务预览：把所属实例眼里「另一台设备上的关联」中指向本机实例的条目重定位为本机可读表达：
// - 若内层是本机任务卡（kanban_board_card），从 otherKanbanInstanceWorkUnits 移出并提升进 entries（首页追加、翻页仅计数防重），
//   优先经由本机关系账本投影解析当前所在项目、标题、所在列与永久删除状态（防止迁移后的过期项目 ID 或已永久删除卡误标可打开）；
// - 若内层是本机独立会话，移出 otherKanbanInstanceWorkUnits 并计入 standaloneSessionCount，与本机关联预览口径保持一致。
function rewriteTaskLongRunningProgressSnapshotRelativeToLocalKanbanInstance(input: {
	procedurePaths: string[];
	isBatch: boolean;
	qualifiedResponse: unknown;
	localPersistentKanbanInstanceId: string;
}): unknown {
	const localPrefix = `${input.localPersistentKanbanInstanceId}~`;
	const rewriteEnvelope = (envelope: unknown): unknown => {
		const data = readSuccessfulResultData(envelope);
		if (typeof data !== "object" || data === null) return envelope;
		const record = data as Record<string, unknown>;
		if (!Array.isArray(record.parallelDevices)) return envelope;
		let mutated = false;
		const nextDevices = record.parallelDevices.map((device) => {
			if (typeof device !== "object" || device === null) return device;
			const devObj = device as Record<string, unknown>;
			const ref = devObj.relatedTaskRef;
			if (typeof ref !== "object" || ref === null) return device;
			const refObj = ref as Record<string, unknown>;
			if (typeof refObj.workspaceId === "string" && refObj.workspaceId.startsWith(localPrefix)) {
				mutated = true;
				return {
					...devObj,
					relatedTaskRef: {
						...refObj,
						workspaceId: refObj.workspaceId.slice(localPrefix.length),
					},
				};
			}
			return device;
		});
		if (!mutated) return envelope;
		const resultObj = readObjectField(envelope, "result");
		if (typeof envelope !== "object" || envelope === null || typeof resultObj !== "object" || resultObj === null) {
			return envelope;
		}
		return {
			...(envelope as Record<string, unknown>),
			result: {
				...(resultObj as Record<string, unknown>),
				data: { ...record, parallelDevices: nextDevices },
			},
		};
	};
	if (input.isBatch && Array.isArray(input.qualifiedResponse)) {
		return input.qualifiedResponse.map((envelope, index) =>
			input.procedurePaths[index] === TASK_LONG_RUNNING_PROGRESS_SNAPSHOT_PROCEDURE_PATH
				? rewriteEnvelope(envelope)
				: envelope,
		);
	}
	return input.procedurePaths[0] === TASK_LONG_RUNNING_PROGRESS_SNAPSHOT_PROCEDURE_PATH
		? rewriteEnvelope(input.qualifiedResponse)
		: input.qualifiedResponse;
}

async function rewriteDirectlyRelatedTaskPreviewPageResultsRelativeToLocalKanbanInstance(input: {
	procedurePaths: string[];
	isBatch: boolean;
	parsedQueryInput: unknown;
	qualifiedResponse: unknown;
	localPersistentKanbanInstanceId: string;
	resolveLocalKanbanBoardCardPreviewMetadata?: PeerKanbanInstanceTrpcRequestForwardingDependencies["resolveLocalKanbanBoardCardPreviewMetadata"];
	resolveLocalKanbanBoardCardPreviewMetadataBatch?: PeerKanbanInstanceTrpcRequestForwardingDependencies["resolveLocalKanbanBoardCardPreviewMetadataBatch"];
}): Promise<unknown> {
	const mergeRelationsDeduplicated = (
		left: DirectlyRelatedTaskPreviewEntry["relations"],
		right: DirectlyRelatedTaskPreviewEntry["relations"],
	): DirectlyRelatedTaskPreviewEntry["relations"] => {
		const seenIds = new Set(left.map((relation) => relation.relationId));
		const merged = [...left];
		for (const relation of right) {
			if (seenIds.has(relation.relationId)) continue;
			seenIds.add(relation.relationId);
			merged.push(relation);
		}
		return merged;
	};
	const rewriteEnvelope = async (envelope: unknown, index: number): Promise<unknown> => {
		const data = readSuccessfulResultData(envelope);
		if (typeof data !== "object" || data === null) return envelope;
		const parsed = getDirectlyRelatedTaskPreviewPageResponseSchema.safeParse(data);
		if (!parsed.success || !parsed.data.otherKanbanInstanceWorkUnits?.length) return envelope;
		const procedureInput = readProcedureInputAt(input.parsedQueryInput, input.isBatch, index);
		const hasCursor = typeof readObjectField(procedureInput, "cursor") === "string";
		const mergedEntries: DirectlyRelatedTaskPreviewEntry[] = [...parsed.data.entries];
		const entryIndexByKey = new Map<string, number>();
		mergedEntries.forEach((entry, idx) => {
			entryIndexByKey.set(
				`${entry.task.workspaceId}\0${entry.task.taskId}\0${entry.task.taskIncarnationCreatedAtEpochMs}`,
				idx,
			);
		});
		const localCardItems = parsed.data.otherKanbanInstanceWorkUnits.flatMap((item) =>
			item.workUnit.owningPersistentKanbanInstanceId === input.localPersistentKanbanInstanceId &&
			item.workUnit.workUnitInOwningKanbanInstanceNamespace.workUnitType === "kanban_board_card"
				? [item.workUnit.workUnitInOwningKanbanInstanceNamespace]
				: [],
		);
		const resolvedMetadataByCardKey = new Map<
			string,
			Awaited<ReturnType<NonNullable<typeof input.resolveLocalKanbanBoardCardPreviewMetadata>>>
		>();
		if (localCardItems.length > 0) {
			if (input.resolveLocalKanbanBoardCardPreviewMetadataBatch) {
				const batchResult = await input
					.resolveLocalKanbanBoardCardPreviewMetadataBatch(localCardItems, { includeDisplayFields: !hasCursor })
					.catch(() => null);
				if (batchResult) {
					for (const [key, value] of batchResult) {
						resolvedMetadataByCardKey.set(key, value);
					}
				}
			} else if (input.resolveLocalKanbanBoardCardPreviewMetadata) {
				for (const cardRef of localCardItems) {
					const rawKey = `${cardRef.workspaceId}\0${cardRef.taskId}\0${cardRef.taskIncarnationCreatedAtEpochMs}`;
					if (resolvedMetadataByCardKey.has(rawKey)) continue;
					const resolved = await input.resolveLocalKanbanBoardCardPreviewMetadata(cardRef).catch(() => null);
					resolvedMetadataByCardKey.set(rawKey, resolved);
				}
			}
		}
		const seenPromotedKeysWithoutEntries = new Map<string, DirectlyRelatedTaskPreviewEntry["relations"]>();
		let promotedCount = 0;
		let mutedOnlyCountDelta = 0;
		let promotedStandaloneSessionCount = 0;
		const remainingOtherKanbanInstanceWorkUnits: NonNullable<typeof parsed.data.otherKanbanInstanceWorkUnits> = [];
		let changed = false;
		const hasResolver = Boolean(
			input.resolveLocalKanbanBoardCardPreviewMetadataBatch || input.resolveLocalKanbanBoardCardPreviewMetadata,
		);
		for (const item of parsed.data.otherKanbanInstanceWorkUnits) {
			if (item.workUnit.owningPersistentKanbanInstanceId !== input.localPersistentKanbanInstanceId) {
				remainingOtherKanbanInstanceWorkUnits.push(item);
				continue;
			}
			const innerWorkUnit = item.workUnit.workUnitInOwningKanbanInstanceNamespace;
			if (innerWorkUnit.workUnitType === "kanban_board_card") {
				changed = true;
				const rawKey = `${innerWorkUnit.workspaceId}\0${innerWorkUnit.taskId}\0${innerWorkUnit.taskIncarnationCreatedAtEpochMs}`;
				const resolvedLocalCard = resolvedMetadataByCardKey.get(rawKey) ?? null;
				const relocatedTask: KanbanBoardCardWorkUnitQualifiedReference = resolvedLocalCard
					? { ...innerWorkUnit, workspaceId: resolvedLocalCard.currentWorkspaceId }
					: innerWorkUnit;
				const entryKey = `${relocatedTask.workspaceId}\0${relocatedTask.taskId}\0${relocatedTask.taskIncarnationCreatedAtEpochMs}`;
				const existingIdx = entryIndexByKey.get(entryKey);
				if (existingIdx !== undefined) {
					const existing = mergedEntries[existingIdx];
					if (existing) {
						const mergedRelations = mergeRelationsDeduplicated(existing.relations, item.relations);
						const nextMutedOnly =
							mergedRelations.length > 0 && mergedRelations.every((relation) => relation.mutedInPresentation);
						if (existing.mutedOnly !== nextMutedOnly) {
							mutedOnlyCountDelta += nextMutedOnly ? 1 : -1;
						}
						mergedEntries[existingIdx] = {
							...existing,
							relations: mergedRelations,
							mutedOnly: nextMutedOnly,
						};
					}
					continue;
				}
				if (hasCursor) {
					const previousRelations = seenPromotedKeysWithoutEntries.get(entryKey);
					if (previousRelations) {
						const previousMutedOnly =
							previousRelations.length > 0 &&
							previousRelations.every((relation) => relation.mutedInPresentation);
						const mergedRelations = mergeRelationsDeduplicated(previousRelations, item.relations);
						const nextMutedOnly =
							mergedRelations.length > 0 && mergedRelations.every((relation) => relation.mutedInPresentation);
						if (previousMutedOnly !== nextMutedOnly) {
							mutedOnlyCountDelta += nextMutedOnly ? 1 : -1;
						}
						seenPromotedKeysWithoutEntries.set(entryKey, mergedRelations);
					} else {
						const mutedOnly =
							item.relations.length > 0 && item.relations.every((relation) => relation.mutedInPresentation);
						seenPromotedKeysWithoutEntries.set(entryKey, item.relations);
						promotedCount += 1;
						if (mutedOnly) mutedOnlyCountDelta += 1;
					}
					continue;
				}
				const mutedOnly =
					item.relations.length > 0 && item.relations.every((relation) => relation.mutedInPresentation);
				entryIndexByKey.set(entryKey, mergedEntries.length);
				mergedEntries.push({
					task: relocatedTask,
					title: resolvedLocalCard?.title ?? null,
					workspaceRepositoryPath: resolvedLocalCard?.workspaceRepositoryPath ?? null,
					lastKnownBoardColumnId: resolvedLocalCard?.lastKnownBoardColumnId ?? null,
					permanentlyRemovedFromBoardAt: resolvedLocalCard?.permanentlyRemovedFromBoardAt ?? null,
					identityKnownToLedger: resolvedLocalCard ? resolvedLocalCard.identityKnownToLedger : !hasResolver,
					mutedOnly,
					relations: item.relations,
				});
				promotedCount += 1;
				if (mutedOnly) mutedOnlyCountDelta += 1;
				continue;
			}
			// 本机独立会话不留在「另一台设备上的关联」下，按本机预览统一口径并入 standaloneSessionCount。
			changed = true;
			promotedStandaloneSessionCount += 1;
		}
		if (!changed) return envelope;
		const result = readObjectField(envelope, "result") as Record<string, unknown>;
		return {
			...(envelope as Record<string, unknown>),
			result: {
				...result,
				data: {
					...parsed.data,
					entries: mergedEntries,
					otherKanbanInstanceWorkUnits: remainingOtherKanbanInstanceWorkUnits,
					totalTaskCount: parsed.data.totalTaskCount + promotedCount,
					mutedOnlyTaskCount: Math.max(0, parsed.data.mutedOnlyTaskCount + mutedOnlyCountDelta),
					standaloneSessionCount: parsed.data.standaloneSessionCount + promotedStandaloneSessionCount,
				},
			},
		};
	};
	if (!input.isBatch) {
		return input.procedurePaths[0] === DIRECTLY_RELATED_TASK_PREVIEW_PAGE_PROCEDURE_PATH
			? await rewriteEnvelope(input.qualifiedResponse, 0)
			: input.qualifiedResponse;
	}
	if (!Array.isArray(input.qualifiedResponse)) return input.qualifiedResponse;
	return await Promise.all(
		input.qualifiedResponse.map((envelope, index) =>
			input.procedurePaths[index] === DIRECTLY_RELATED_TASK_PREVIEW_PAGE_PROCEDURE_PATH
				? rewriteEnvelope(envelope, index)
				: Promise.resolve(envelope),
		),
	);
}

type ForwardingRejectionCode = keyof typeof TRPC_ERROR_CODES_BY_KEY;

class ForwardingRejection extends Error {
	constructor(
		readonly code: ForwardingRejectionCode,
		message: string,
	) {
		super(message);
	}
}

function buildTrpcErrorEnvelope(code: ForwardingRejectionCode, message: string, path: string) {
	return {
		error: {
			message,
			code: TRPC_ERROR_CODES_BY_KEY[code],
			// 多个错误码共用同一个 JSON-RPC 数值码，HTTP 状态必须按错误码名取。
			data: { code, httpStatus: getHTTPStatusCodeFromError(new TRPCError({ code, message })), path },
		},
	};
}

function writesTaskSubtitle(path: string, data: unknown): boolean {
	if (path === PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH)
		return Boolean(readObjectField(readObjectField(data, "requested"), "taskSubtitle"));
	if (path === "runtime.mutateWorkspaceTaskEditDrafts") {
		const mutation = readObjectField(data, "mutation");
		const drafts = readObjectField(mutation, "drafts");
		return (Array.isArray(drafts) ? drafts : [readObjectField(mutation, "draft")]).some((draft) =>
			Boolean(readObjectField(draft, "taskSubtitle")),
		);
	}
	if (path !== "taskCardAction.updateTaskCardFieldValues") return false;
	const update = readObjectField(data, "taskCardFieldUpdate");
	return ["taskCardFieldValuePatch", "kanbanCliTaskCardFieldUpdateRawInput"].some(
		(key) => readObjectField(readObjectField(update, key), "taskSubtitle") !== undefined,
	);
}

function retiredAutomationRejection(path: string, data: unknown): string | null {
	if (path === "runtime.sendTaskChatMessage") {
		const chat = runtimeTaskChatSendRequestSchema.safeParse(data);
		if (!chat.success) return "会话消息格式无效，请刷新页面后重试。";
		if (isIncompatibleGitAction(chat.data)) return LEGACY_GIT_ACTION_MESSAGE;
	}
	if (
		path === "taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree" &&
		isRetiredAutoReviewCompletion(readObjectField(data, "boardMutationInitiator"))
	)
		return RETIRED_AUTO_REVIEW_DONE_MESSAGE;
	if (path === PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH || path === "taskCardAction.updateTaskCardFieldValues") {
		const update = readObjectField(data, "taskCardFieldUpdate");
		if (
			[
				readObjectField(data, "requested"),
				readObjectField(update, "taskCardFieldValuePatch"),
				readObjectField(update, "kanbanCliTaskCardFieldUpdateRawInput"),
			].some((fields) => readObjectField(fields, "autoReviewEnabled") === true)
		)
			return "自动评审已退役，请刷新页面后重试。";
	}
	return null;
}

function writeTrpcErrorResponse(
	response: ServerResponse,
	input: { procedurePaths: string[]; isBatch: boolean; code: ForwardingRejectionCode; message: string },
): void {
	const envelopes = input.procedurePaths.map((path) => buildTrpcErrorEnvelope(input.code, input.message, path));
	const first = envelopes[0] ?? buildTrpcErrorEnvelope(input.code, input.message, "");
	response.writeHead(first.error.data.httpStatus, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
	});
	response.end(JSON.stringify(input.isBatch ? envelopes : first));
}

async function readRequestBodyText(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
		size += buffer.length;
		if (size > MAXIMUM_FORWARDED_REQUEST_BODY_BYTES) {
			throw new ForwardingRejection("PAYLOAD_TOO_LARGE", "发往其他实例的请求体过大。");
		}
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function parseJsonOrReject(text: string, description: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new ForwardingRejection("BAD_REQUEST", `${description}不是合法 JSON。`);
	}
}

export interface PeerKanbanInstanceTrpcRequestForwardingDependencies {
	probeTaskSubtitleSupport?: (
		endpoint: ReturnType<typeof buildOutboundEndpointFromPairedPeerRecord>,
	) => Promise<boolean>;
	visualizationContent?: PeerVisualizationContent;
	isVerifiedBrowserForPublicMainConfirmation?: (request: IncomingMessage) => Promise<boolean>;
	isVerifiedBrowserForHandover?: (request: IncomingMessage) => Promise<boolean>;
	verifyWebUiPageLoadRequestOriginNonce: (
		request: IncomingMessage,
	) => KanbanWebUiPageLoadRequestOriginNonceVerificationStatus;
	// 写请求转发前，在本机把发起方（哪张卡的 agent / 哪个页面）解析出来转述给所属实例；它只在本机解析得出来。
	// 10d58 起带会话上下文（信封字段），一并转述；跨实例建卡确认后也用它在本机补记反向事件。
	resolveLocalRequestOriginActor?: (
		request: IncomingMessage,
	) => Promise<ResolvedKanbanActorWithEventEnvelopeContext | null>;
	// 10d58：跨实例建卡得到确认后在本机账本补记「本机的谁在另一实例上建了哪张卡」。必须不阻塞、不抛错。
	recordTaskCardCreationOnOtherKanbanInstanceConfirmed?: (
		confirmation: TaskCardCreationOnOtherKanbanInstanceConfirmation,
	) => void;
	// 10d58：本机持久实例 ID（读不到为 null）；用来把任务创始来源的「读取方」改成本机。
	readLocalPersistentKanbanInstanceId?: () => Promise<string | null>;
	// 2dfb8：重定位远端关联预览中指向本机实例的任务卡时，按本机账本投影解析最新项目、标题与永久删除态。
	resolveLocalKanbanBoardCardPreviewMetadata?: (card: KanbanBoardCardWorkUnitQualifiedReference) => Promise<{
		currentWorkspaceId: string;
		title: string | null;
		workspaceRepositoryPath: string | null;
		lastKnownBoardColumnId: string | null;
		permanentlyRemovedFromBoardAt: number | null;
		identityKnownToLedger: boolean;
	} | null>;
	// 批处理版本：单次读取本机账本投影与项目索引，非首页时可跳过标题/路径读取避免 N×P 重复 I/O。
	resolveLocalKanbanBoardCardPreviewMetadataBatch?: (
		cards: readonly KanbanBoardCardWorkUnitQualifiedReference[],
		options: { includeDisplayFields: boolean },
	) => Promise<
		Map<
			string,
			{
				currentWorkspaceId: string;
				title: string | null;
				workspaceRepositoryPath: string | null;
				lastKnownBoardColumnId: string | null;
				permanentlyRemovedFromBoardAt: number | null;
				identityKnownToLedger: boolean;
			}
		>
	>;
	// 测试注入：默认用全局 fetch。
	fetchFromOwningInstance?: typeof fetch;
	findPairedPeer?: (
		persistentKanbanInstanceId: string,
	) => Promise<PairedPeerKanbanInstanceRecordWithAccessToken | null>;
	// 不给就不缓存（测试默认如此）。
	lastReadWorkspaceBoardStore?: PeerKanbanInstanceLastReadWorkspaceBoardStore | null;
	lastReadTokenUsageStore?: PeerKanbanInstanceLastReadTokenUsageStore | null;
	taskConversationHistoryCacheStore?: TaskConversationHistoryCacheStore | null;
}

// 返回 true 表示请求已由转发器处理完（含拒绝）；false 表示这不是带限定项目 ID 的请求，交回本机 tRPC 处理。
export async function forwardTrpcHttpRequestToOwningPeerKanbanInstanceWhenWorkspaceIdIsQualified(
	dependencies: PeerKanbanInstanceTrpcRequestForwardingDependencies,
	input: {
		request: IncomingMessage;
		response: ServerResponse;
		requestUrl: URL;
		requestedWorkspaceId: string | null;
	},
): Promise<boolean> {
	const { request, response, requestUrl, requestedWorkspaceId } = input;
	if (!requestedWorkspaceId?.includes("~")) return false;

	const procedurePaths = decodeURIComponent(requestUrl.pathname.slice(TRPC_PATH_PREFIX.length))
		.split(",")
		.filter((path) => path.length > 0);
	const isBatch = requestUrl.searchParams.get("batch") === "1";
	const sends: {
		row: OutboundMessage;
		index: number;
		text: string;
		taskId: string;
		idempotencyKey: string;
	}[] = [];
	const warn = (result: string) => {
		if (result !== "ok" && !response.headersSent) response.setHeader(OUTBOUND_MESSAGE_WARNING_HEADER, result);
	};
	const record = createOutboundRecorder();
	let finished = false;
	let replaced = false;
	const finish = async (json?: unknown, code?: ForwardingRejectionCode) => {
		if (!sends.length || finished) return;
		finished = true;
		warn(
			await record((entries) => {
				for (const send of sends) {
					const row = entries.find((item) => item.id === send.row.id);
					if (!row) continue;
					const envelope = readEnvelopeAt(json, isBatch, send.index);
					const data = readSuccessfulResultData(envelope);
					const failure =
						code ?? readObjectField(readObjectField(readObjectField(envelope, "error"), "data"), "code");
					if (data)
						applyReceipt(row, data, send.text, undefined, {
							...row,
							taskId: send.taskId,
							idempotencyKey: send.idempotencyKey,
						});
					else if (failure === "UNAUTHORIZED") markUnknown(row, "revoked", true);
					else if (failure === "FORBIDDEN" || failure === "BAD_REQUEST" || failure === "PRECONDITION_FAILED") {
						markUnknown(row, "rejected", true);
						if (row.status === "unknown") row.status = "failed";
					} else markUnknown(row, "unconfirmed");
					replaced ||= row.reason === "replaced";
				}
				return true;
			}),
		);
	};
	const reject = async (code: ForwardingRejectionCode, message: string): Promise<true> => {
		await finish(undefined, code);
		writeTrpcErrorResponse(response, { procedurePaths, isBatch, code, message });
		return true;
	};

	try {
		const target = parsePeerKanbanInstanceQualifiedWorkspaceId(requestedWorkspaceId);
		if (!target) return reject("BAD_REQUEST", "项目 ID 的实例限定不合法。");
		const notForwardable = procedurePaths.filter(
			(path) => !isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(path),
		);
		if (procedurePaths.length === 0 || notForwardable.length > 0) {
			return reject(
				"FORBIDDEN",
				`这个操作不支持在其他实例的项目上执行${notForwardable.length > 0 ? `（${notForwardable.join("、")}）` : ""}，请在所属实例上操作。`,
			);
		}
		const nonceStatus = dependencies.verifyWebUiPageLoadRequestOriginNonce(request);
		if (nonceStatus === "unknown") {
			return reject(
				"PRECONDITION_FAILED",
				KANBAN_WEB_UI_PAGE_LOAD_REQUEST_ORIGIN_NONCE_UNKNOWN_REACQUIRE_AND_RETRY_ERROR_MESSAGE,
			);
		}
		// 强制交接走独立请求。仅本机已核验的网页可获得转发证明，不透传下游同名头。
		const handoverBrowserRequest =
			!isBatch &&
			procedurePaths.length === 1 &&
			[
				"runtime.requestTaskMainSessionHandover",
				"runtime.interruptTaskMainSessionHandover",
				"runtime.prepareTaskMainSessionHandover",
				"runtime.getTaskMainSessionHandoverStatus",
			].includes(procedurePaths[0]) &&
			nonceStatus === "verified" &&
			(await dependencies.isVerifiedBrowserForHandover?.(request));
		const publicMainBrowserRequest = procedurePaths.some(
			(path) =>
				path === "workspace.listPublicMainConfirmations" || path === "workspace.decidePublicMainConfirmation",
		);
		if (
			publicMainBrowserRequest &&
			(request.method !== "POST" ||
				nonceStatus !== "verified" ||
				!(await dependencies.isVerifiedBrowserForPublicMainConfirmation?.(request)))
		)
			return reject("FORBIDDEN", "推送确认必须来自已验证的看板网页。");
		const peerConfigurationGeneration = getPeerKanbanInstanceConfigurationGeneration(
			target.persistentKanbanInstanceId,
		);
		const peer = await (dependencies.findPairedPeer ?? findPairedPeerKanbanInstanceRecordWithAccessToken)(
			target.persistentKanbanInstanceId,
		);
		if (!peer) return reject("NOT_FOUND", "这个项目所属的实例尚未与本实例配对，或配对已被移除。");

		const method = (request.method ?? "GET").toUpperCase();
		if (method !== "GET" && method !== "POST") return reject("METHOD_NOT_SUPPORTED", "只转发 GET 与 POST。");

		const effectiveEndpoint = buildOutboundEndpointFromPairedPeerRecord(peer);
		const upstreamUrl = new URL(`${effectiveEndpoint.ingressBaseUrl}${TRPC_PATH_PREFIX}${procedurePaths.join(",")}`);
		if (isBatch) upstreamUrl.searchParams.set("batch", "1");
		const rawInput = requestUrl.searchParams.get("input");
		let parsedQueryInput: unknown;
		if (rawInput !== null) {
			parsedQueryInput = parseJsonOrReject(rawInput, "请求的 input 参数");
			upstreamUrl.searchParams.set(
				"input",
				JSON.stringify(
					rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
						parsedQueryInput,
						target.persistentKanbanInstanceId,
					),
				),
			);
		}
		let upstreamBody: string | undefined;
		let parsedBody: unknown;
		let forwardedRequestOriginActorHeaderValue: string | null = null;
		// 10d58：跨实例建卡的反向确认要用本机行动者；只在会用到时解析（建卡写请求、按原键查询）。
		let localRequestOriginActor: ResolvedKanbanActorWithEventEnvelopeContext | null = null;
		if (method === "POST") {
			const bodyText = await readRequestBodyText(request);
			parsedBody = bodyText.trim().length === 0 ? undefined : parseJsonOrReject(bodyText, "请求体");
			// 旧属主仍可能执行早期快捷请求。沿用整批拒绝语义，任何一项命中都不转发。
			for (const [index, path] of procedurePaths.entries()) {
				const reason = retiredAutomationRejection(path, readProcedureInputAt(parsedBody, isBatch, index));
				if (reason)
					return reject(
						"BAD_REQUEST",
						isBatch && procedurePaths.length > 1 ? `本批请求均未转发，请刷新后分别重试。${reason}` : reason,
					);
			}
			// 旧端会静默丢弃副标题。只有确实写入或清空时才协商，一批请求只探测一次。
			if (
				procedurePaths.some((path, index) =>
					writesTaskSubtitle(path, readProcedureInputAt(parsedBody, isBatch, index)),
				)
			) {
				const probe =
					dependencies.probeTaskSubtitleSupport ??
					(async (endpoint: typeof effectiveEndpoint) => {
						const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(endpoint);
						return (
							handshake.owningPersistentKanbanInstanceId === peer.persistentKanbanInstanceId &&
							handshake.grantId === peer.grantId &&
							handshake.supportsTaskSubtitle === true
						);
					});
				if (!(await probe(effectiveEndpoint).catch(() => false)))
					return reject(
						"PRECONDITION_FAILED",
						"无法确认所属实例支持任务副标题，未提交更改。请检查连接或升级所属实例。",
					);
			}
			upstreamBody =
				parsedBody === undefined
					? bodyText
					: JSON.stringify(
							rewriteQualifiedWorkspaceIdsToBareForOwningKanbanInstance(
								parsedBody,
								target.persistentKanbanInstanceId,
							),
						);
			// 推送确认要求可核对的网页来源。普通操作仍可仅记录来访实例。
			const resolvedLocalActor = await dependencies.resolveLocalRequestOriginActor?.(request).catch(() => null);
			if (
				publicMainBrowserRequest &&
				resolvedLocalActor?.resolvedKanbanActor.kanbanActorKind !==
					"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation"
			)
				return reject("FORBIDDEN", "未能核对推送确认的网页来源。");
			localRequestOriginActor = resolvedLocalActor
				? refineLocalRequestOriginActorWithWebUiBoardMutationInitiatorOfPeerBacklogTaskCreation(
						resolvedLocalActor,
						{
							procedurePaths,
							isBatch,
							parsedBody,
							nonceVerificationStatus: dependencies.verifyWebUiPageLoadRequestOriginNonce(request),
						},
					)
				: null;
			forwardedRequestOriginActorHeaderValue = encodeKanbanPeerInstanceForwardedRequestOriginActorHeaderValue(
				buildForwardedRequestOriginActorDeclaration(localRequestOriginActor),
			);
			// 发出之前记下原发起方：回执丢失后按原键查到的结果也归到它名下。
			if (localRequestOriginActor && dependencies.recordTaskCardCreationOnOtherKanbanInstanceConfirmed) {
				for (const idempotencyKey of readPeerBacklogTaskCreationIdempotencyKeys({
					procedurePaths,
					isBatch,
					parsedBody,
				})) {
					rememberOriginalRequestOriginActorOfPeerBacklogTaskCreation(
						buildPeerBacklogTaskCreationOriginalActorKey({
							owningPersistentKanbanInstanceId: target.persistentKanbanInstanceId,
							workspaceIdOnOwningKanbanInstance: target.workspaceId,
							idempotencyKey,
						}),
						localRequestOriginActor,
						Date.now(),
					);
				}
			}
		}

		// 待审列表虽要求 act_as_user 和网页身份，独立的列表读取仍可在断线时取消。决定请求保留原写语义。
		const isReadOnlyForward =
			method === "GET" ||
			(procedurePaths.length === 1 && procedurePaths[0] === "workspace.listPublicMainConfirmations") ||
			(procedurePaths.length > 0 &&
				procedurePaths.every(
					(path) =>
						resolvePeerKanbanInstanceIngressProcedureClassification(path)?.minimumPermissionLevel === "read",
				));
		const requestTimeoutMs = isReadOnlyForward
			? FORWARDED_READ_REQUEST_TIMEOUT_MS
			: FORWARDED_WRITE_REQUEST_TIMEOUT_MS;
		// 发请求之前取清理代次：请求在路上时发生撤权或移除配对，读到的看板与会话历史都不写进缓存。
		const purgeGenerationAtRequestStart =
			dependencies.lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(target.persistentKanbanInstanceId) ?? 0;
		const historyCachePurgeGenerationAtRequestStart =
			dependencies.taskConversationHistoryCacheStore?.currentPurgeGenerationOfPeer(
				target.persistentKanbanInstanceId,
			) ?? 0;
		const historyCacheRequestOrderWatermark =
			dependencies.taskConversationHistoryCacheStore?.allocateRequestOrderWatermark() ?? 0;
		const ingressFetch = createPeerKanbanInstanceIngressFetch({
			tlsCertificateSha256Fingerprint: effectiveEndpoint.tlsCertificateSha256Fingerprint,
			baseFetch: dependencies.fetchFromOwningInstance,
		});
		// 只读转发（含 GET 与 read 档只读 POST 如 getTaskConversationHistoryMessageBodies）联动下游断连取消：
		// 浏览器切换任务或主动 abort 时立即中止上游读取，不向已关闭连接写响应也不重试。
		// 写 POST 故意不联动下游断连取消，保留既有「结果未确认」与幂等确认语义。
		const clientDisconnectAbortController = isReadOnlyForward ? new AbortController() : null;
		let clientDisconnectedBeforeResponseEnded = false;
		const onDownstreamResponseClose = () => {
			if (!clientDisconnectAbortController || response.writableEnded) return;
			clientDisconnectedBeforeResponseEnded = true;
			clientDisconnectAbortController.abort(new Error("downstream_client_disconnected"));
		};
		if (clientDisconnectAbortController) {
			if (response.destroyed && !response.writableEnded) {
				onDownstreamResponseClose();
			} else {
				response.once("close", onDownstreamResponseClose);
			}
		}
		// 这里的 peer 是实际取用凭据的配对。只关联本机 CLI 的同一次自动重试，不靠同键合并人工发送。
		const header = request.headers[OUTBOUND_MESSAGE_ID_HEADER];
		const [priorId, priorGrant] = typeof header === "string" ? header.split(".") : [];
		const grantFingerprint = digest(peer.grantId);
		if (priorId && priorGrant !== grantFingerprint) {
			warn(
				await record((entries) => {
					const original = entries.find((item) => item.id === priorId);
					if (original) markUnknown(original, "revoked", true);
					return !!original;
				}),
			);
			return reject("PRECONDITION_FAILED", "配对授权已变更，投递结果未知。");
		}
		for (const [index, path] of procedurePaths.entries()) {
			if (path !== "runtime.deliverPeerInstanceOriginatedTaskMessage" || method !== "POST") continue;
			const parsed = peerKanbanInstanceOriginatedTaskMessageDeliveryRequestSchema.safeParse(
				readProcedureInputAt(parsedBody, isBatch, index),
			);
			if (!parsed.success) continue;
			const msg = parsed.data;
			const row = createOutboundMessage(
				{
					instanceId: target.persistentKanbanInstanceId,
					workspaceId: target.workspaceId,
					taskId: msg.taskId.trim(),
					idempotencyKey: msg.idempotencyKey.trim(),
					promptSha256: digest(msg.text),
					byteLength: Buffer.byteLength(msg.text),
					attemptId: msg.targetTaskConversationSessionId?.trim() || undefined,
					expectedCreatedAt: msg.expectedTaskIncarnationCreatedAtEpochMs,
					maxWaitForAgentIdleMs: msg.agentIdleGate?.maxWaitForAgentIdleMs,
				},
				peer.grantId,
				localRequestOriginActor?.resolvedKanbanActor ?? null,
				randomUUID(),
			);
			sends.push({
				row,
				index,
				text: msg.text,
				taskId: msg.taskId.trim(),
				idempotencyKey: msg.idempotencyKey.trim(),
			});
		}
		if (sends.length) {
			// 同一命令沿用第一次实际使用的 grant。账本只统计次数，不决定能否重试。
			if (priorId && procedurePaths.length !== 1) return reject("BAD_REQUEST", "同键重试只支持单条消息。");
			const result = await record((entries) => {
				for (const send of sends) {
					const original =
						priorId &&
						entries.find((row) => row.id === priorId && sameKey(row, send.row) && sameIntent(row, send.row));
					if (original) {
						original.requests++;
						if (original.status === "unknown") {
							original.status = original.redacted ? "unknown" : "preparing";
							original.reason = original.redacted ? "unconfirmed" : undefined;
						}
						original.updatedAt = Date.now();
						send.row = original;
					} else {
						if (priorId) send.row.requests = 2;
						entries.unshift(send.row);
					}
				}
				return true;
			});
			warn(result);
			if (sends.length === 1)
				response.setHeader(OUTBOUND_MESSAGE_ID_HEADER, `${sends[0].row.id}.${grantFingerprint}`);
		}
		const sendToOwningInstance = async () => {
			const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
			const upstreamSignal = clientDisconnectAbortController
				? AbortSignal.any([timeoutSignal, clientDisconnectAbortController.signal])
				: timeoutSignal;
			return await ingressFetch(upstreamUrl, {
				method,
				headers: {
					authorization: buildPeerKanbanInstanceIngressAuthorizationHeaderValue(effectiveEndpoint.accessToken),
					[PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME]: String(
						PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
					),
					"x-kanban-workspace-id": target.workspaceId,
					...(handoverBrowserRequest ? { [PEER_HANDOVER_BROWSER_HEADER]: "1" } : {}),
					...(publicMainBrowserRequest ? { [PEER_PUBLIC_MAIN_BROWSER_HEADER]: "1" } : {}),
					// 允许 Node fetch 协商 gzip/br 压缩（响应经 .text() 自动解压后再在本机改写并交给本机压缩层），显著降低大看板传输耗时。
					...(upstreamBody === undefined ? {} : { "content-type": "application/json" }),
					...(forwardedRequestOriginActorHeaderValue === null
						? {}
						: {
								[KANBAN_PEER_INSTANCE_FORWARDED_REQUEST_ORIGIN_ACTOR_REQUEST_HEADER_NAME]:
									forwardedRequestOriginActorHeaderValue,
							}),
				},
				body: upstreamBody,
				signal: upstreamSignal,
			});
		};
		// 写请求一旦发出，任何失败都只能报「结果未确认」：所属实例可能已经执行。
		const rejectUnconfirmedWrite = (whatHappened: string) =>
			reject(
				"BAD_GATEWAY",
				`${whatHappened}，这次写操作的结果未确认：所属实例「${peer.displayName}」可能已经执行。请重新读取它的状态后再决定是否重试。`,
			);

		let upstreamResponse: Response;
		let upstreamText: string;
		try {
			if (clientDisconnectedBeforeResponseEnded) return true;
			try {
				upstreamResponse = await sendToOwningInstance();
			} catch (firstError) {
				if (clientDisconnectedBeforeResponseEnded) return true;
				// TLS 指纹不匹配或明文降级在发送任何 HTTP 请求头之前就被阻断，写请求也确知未发出。
				if (
					firstError instanceof PeerKanbanInstanceTlsCertificateMismatchError ||
					firstError instanceof PeerKanbanInstanceInsecureDowngradeRejectedError
				) {
					return reject("PRECONDITION_FAILED", firstError.message);
				}
				const firstFailure = classifyPeerKanbanInstanceIngressRequestFailure(firstError, {
					ingressBaseUrl: effectiveEndpoint.ingressBaseUrl,
				});
				if (!isReadOnlyForward) {
					// 写请求保持保守的 502「结果未确认」契约，同时在原因中明确点出本机转发端口未监听或超时。
					return rejectUnconfirmedWrite(
						firstFailure.reasonCode === "local_tunnel_port_not_listening"
							? `本机转发端口（${upstreamUrl.host}）未监听（本地中转隧道未启动或已退出）`
							: isRequestTimeoutError(firstError)
								? `所属实例在 ${Math.round(requestTimeoutMs / 1000)} 秒内没有应答`
								: "与所属实例的连接中断",
					);
				}
				// 读请求只在「连接没能建立」时重试一次；超时与 TLS 握手错误不做无谓重试。
				if (!isConnectionEstablishmentFailure(firstError)) {
					return reject(
						isRequestTimeoutError(firstError) ? "GATEWAY_TIMEOUT" : "SERVICE_UNAVAILABLE",
						firstFailure.reasonCode === "local_tunnel_port_not_listening" ||
							firstFailure.reasonCode === "tunnel_upstream_unreachable" ||
							firstFailure.reasonCode === "tls_handshake_failed"
							? firstFailure.message
							: isRequestTimeoutError(firstError)
								? `所属实例「${peer.displayName}」在 ${Math.round(requestTimeoutMs / 1000)} 秒内没有应答。`
								: `所属实例「${peer.displayName}」当前不可达。`,
					);
				}
				try {
					recordNetworkEvent({
						layer: "application",
						feature: "peer.http.retry",
						peer: target.persistentKanbanInstanceId,
					});
					upstreamResponse = await sendToOwningInstance();
				} catch (secondError) {
					if (clientDisconnectedBeforeResponseEnded) return true;
					if (
						secondError instanceof PeerKanbanInstanceTlsCertificateMismatchError ||
						secondError instanceof PeerKanbanInstanceInsecureDowngradeRejectedError
					) {
						return reject("PRECONDITION_FAILED", secondError.message);
					}
					const secondFailure = classifyPeerKanbanInstanceIngressRequestFailure(secondError, {
						ingressBaseUrl: effectiveEndpoint.ingressBaseUrl,
					});
					const secondStatusCode = isRequestTimeoutError(secondError) ? "GATEWAY_TIMEOUT" : "SERVICE_UNAVAILABLE";
					if (
						secondFailure.reasonCode === "local_tunnel_port_not_listening" ||
						secondFailure.reasonCode === "tunnel_upstream_unreachable" ||
						secondFailure.reasonCode === "tls_handshake_failed"
					) {
						return reject(secondStatusCode, secondFailure.message);
					}
					return reject(
						secondStatusCode,
						isRequestTimeoutError(secondError)
							? `所属实例「${peer.displayName}」在 ${Math.round(requestTimeoutMs / 1000)} 秒内没有应答。`
							: `所属实例「${peer.displayName}」当前不可达。`,
					);
				}
			}

			if (upstreamResponse.status === 401) {
				await upstreamResponse.body?.cancel();
				if (
					peerConfigurationGeneration !==
					getPeerKanbanInstanceConfigurationGeneration(target.persistentKanbanInstanceId)
				)
					return reject(
						sends.length || priorId ? "SERVICE_UNAVAILABLE" : "UNAUTHORIZED",
						"配对配置已变更，请重试。",
					);
				dependencies.visualizationContent?.forget(target.persistentKanbanInstanceId);
				await dependencies.lastReadWorkspaceBoardStore
					?.removeAllOfPeer(target.persistentKanbanInstanceId)
					.catch(() => undefined);
				await dependencies.lastReadTokenUsageStore
					?.removeAllOfPeer(target.persistentKanbanInstanceId)
					.catch(() => undefined);
				await dependencies.taskConversationHistoryCacheStore
					?.removeAllOfPeer(target.persistentKanbanInstanceId)
					.catch(() => undefined);
				if (clientDisconnectedBeforeResponseEnded) return true;
				return reject(
					"UNAUTHORIZED",
					`所属实例「${peer.displayName}」拒绝了本实例的访问令牌：授权可能已被撤销，需要在所属实例重新签发并重新配对。`,
				);
			}
			if (upstreamResponse.status === 426) {
				await upstreamResponse.body?.cancel();
				if (clientDisconnectedBeforeResponseEnded) return true;
				return reject(
					"PRECONDITION_FAILED",
					`所属实例「${peer.displayName}」与本实例的跨实例协议版本不一致，暂时只能查看它的项目目录；请把两台设备升级到相同版本。`,
				);
			}
			try {
				upstreamText = await upstreamResponse.text();
			} catch {
				if (clientDisconnectedBeforeResponseEnded) return true;
				// 响应头到了、正文没读完：对写请求同样是「结果未确认」。
				return isReadOnlyForward
					? reject("GATEWAY_TIMEOUT", `所属实例「${peer.displayName}」的应答没有传完。`)
					: rejectUnconfirmedWrite("所属实例的应答没有传完");
			}
			if (clientDisconnectedBeforeResponseEnded) return true;
		} finally {
			if (clientDisconnectAbortController) {
				response.off("close", onDownstreamResponseClose);
			}
		}
		let upstreamJson: unknown;
		try {
			upstreamJson = JSON.parse(upstreamText);
		} catch {
			return reject("BAD_GATEWAY", `所属实例「${peer.displayName}」返回了无法解析的响应。`);
		}
		// 入口在进 tRPC 之前自己拒绝的请求，正文是 `{ error: "<说明>" }` 而不是 tRPC 的错误信封：换成本机调用方认得的错误，
		// 否则 tRPC 客户端只会报「响应无法解析」。入口兜底的 500 可能发生在执行之后，写请求按结果未确认报。
		const ingressLevelRejectionMessage =
			!upstreamResponse.ok &&
			typeof upstreamJson === "object" &&
			upstreamJson !== null &&
			typeof (upstreamJson as { error?: unknown }).error === "string"
				? (upstreamJson as { error: string }).error
				: null;
		if (ingressLevelRejectionMessage !== null) {
			if (upstreamResponse.status >= 500 && !isReadOnlyForward) {
				return rejectUnconfirmedWrite(`所属实例的对端入口处理请求时出错（${ingressLevelRejectionMessage}）`);
			}
			return reject(
				upstreamResponse.status === 403
					? "FORBIDDEN"
					: upstreamResponse.status === 404
						? "NOT_FOUND"
						: "BAD_GATEWAY",
				`所属实例「${peer.displayName}」的对端入口拒绝了这次请求（HTTP ${upstreamResponse.status}）：${ingressLevelRejectionMessage}`,
			);
		}
		let qualifiedResponse = qualifyBareWorkspaceIdsFromOwningKanbanInstance(
			upstreamJson,
			target.persistentKanbanInstanceId,
		);
		// 10d58：跨实例建卡得到确认（建卡应答或按原键查到）时在本机补记反向事件，记在原发起方名下。不等待、不改变交还的应答。
		if (dependencies.recordTaskCardCreationOnOtherKanbanInstanceConfirmed) {
			try {
				for (const confirmation of collectPeerBacklogTaskCreationConfirmations({
					procedurePaths,
					isBatch,
					upstreamJson,
					parsedBody,
					parsedQueryInput,
				})) {
					const originalActor =
						confirmation.idempotencyKey === null
							? null
							: (originalRequestOriginActorOfPeerBacklogTaskCreationByKey.get(
									buildPeerBacklogTaskCreationOriginalActorKey({
										owningPersistentKanbanInstanceId: target.persistentKanbanInstanceId,
										workspaceIdOnOwningKanbanInstance: target.workspaceId,
										idempotencyKey: confirmation.idempotencyKey,
									}),
								)?.actor ?? null);
					const confirmingActor =
						originalActor ??
						(confirmation.procedurePath === PEER_BACKLOG_TASK_CREATION_PROCEDURE_PATH
							? localRequestOriginActor
							: null);
					if (!confirmingActor) continue;
					dependencies.recordTaskCardCreationOnOtherKanbanInstanceConfirmed({
						owningPersistentKanbanInstanceId: target.persistentKanbanInstanceId,
						owningKanbanInstanceDisplayName: peer.displayName,
						workspaceIdOnOwningKanbanInstance: target.workspaceId,
						taskId: confirmation.taskId,
						taskIncarnationCreatedAtEpochMs: confirmation.taskIncarnationCreatedAtEpochMs,
						peerInstanceOriginatedBacklogTaskCreationIdempotencyKey: confirmation.idempotencyKey,
						confirmedByProcedurePath: confirmation.procedurePath,
						localRequestOriginActor: confirmingActor,
					});
				}
			} catch {
				// 反向记录只是元数据：任何意外都不能影响已经拿到的应答。
			}
		}
		if (
			(procedurePaths.includes(TASK_CREATION_ORIGIN_PROCEDURE_PATH) ||
				procedurePaths.includes(DIRECTLY_RELATED_TASK_PREVIEW_PAGE_PROCEDURE_PATH) ||
				procedurePaths.includes(TASK_LONG_RUNNING_PROGRESS_SNAPSHOT_PROCEDURE_PATH)) &&
			dependencies.readLocalPersistentKanbanInstanceId
		) {
			const localPersistentKanbanInstanceId = await dependencies
				.readLocalPersistentKanbanInstanceId()
				.catch(() => null);
			if (localPersistentKanbanInstanceId) {
				if (procedurePaths.includes(TASK_CREATION_ORIGIN_PROCEDURE_PATH)) {
					qualifiedResponse = rewriteTaskCreationOriginResultsRelativeToLocalKanbanInstance({
						procedurePaths,
						isBatch,
						qualifiedResponse,
						owningPersistentKanbanInstanceId: target.persistentKanbanInstanceId,
						localPersistentKanbanInstanceId,
					});
				}
				if (procedurePaths.includes(DIRECTLY_RELATED_TASK_PREVIEW_PAGE_PROCEDURE_PATH)) {
					qualifiedResponse = await rewriteDirectlyRelatedTaskPreviewPageResultsRelativeToLocalKanbanInstance({
						procedurePaths,
						isBatch,
						parsedQueryInput,
						qualifiedResponse,
						localPersistentKanbanInstanceId,
						resolveLocalKanbanBoardCardPreviewMetadata: dependencies.resolveLocalKanbanBoardCardPreviewMetadata,
						resolveLocalKanbanBoardCardPreviewMetadataBatch:
							dependencies.resolveLocalKanbanBoardCardPreviewMetadataBatch,
					});
				}
				if (procedurePaths.includes(TASK_LONG_RUNNING_PROGRESS_SNAPSHOT_PROCEDURE_PATH)) {
					qualifiedResponse = rewriteTaskLongRunningProgressSnapshotRelativeToLocalKanbanInstance({
						procedurePaths,
						isBatch,
						qualifiedResponse,
						localPersistentKanbanInstanceId,
					});
				}
			}
		}
		// 请求在途期间若另一并发请求收到 401 撤权或配对被移除，拒绝把撤权前的过期响应交回浏览器，避免复活已清缓存与页面。
		const peerRevokedOrPurgedDuringRequest =
			(dependencies.lastReadWorkspaceBoardStore?.currentPurgeGenerationOfPeer(target.persistentKanbanInstanceId) ??
				purgeGenerationAtRequestStart) !== purgeGenerationAtRequestStart ||
			(dependencies.taskConversationHistoryCacheStore?.currentPurgeGenerationOfPeer(
				target.persistentKanbanInstanceId,
			) ?? historyCachePurgeGenerationAtRequestStart) !== historyCachePurgeGenerationAtRequestStart;
		if (peerRevokedOrPurgedDuringRequest) {
			return reject(
				"UNAUTHORIZED",
				`所属实例「${peer.displayName}」的访问令牌在请求期间已失效：授权可能已被撤销，已清除本机缓存。`,
			);
		}
		// 单发和合批都要替换整个预览结果。所属端内部凭据和 URL 不能交给浏览器。
		if (procedurePaths.includes("taskVisualizationArtifacts.preparePreview")) {
			if (
				!dependencies.visualizationContent ||
				peerConfigurationGeneration !==
					getPeerKanbanInstanceConfigurationGeneration(target.persistentKanbanInstanceId) ||
				(isBatch && (!Array.isArray(qualifiedResponse) || qualifiedResponse.length !== procedurePaths.length))
			)
				return reject("BAD_GATEWAY", "无法准备远端可视化。");
			for (const [index, path] of procedurePaths.entries()) {
				if (path !== "taskVisualizationArtifacts.preparePreview") continue;
				const envelope = readEnvelopeAt(qualifiedResponse, isBatch, index);
				if (readObjectField(envelope, "error") !== undefined) continue;
				try {
					const data = dependencies.visualizationContent.prepare(
						peer,
						requestedWorkspaceId,
						readProcedureInputAt(method === "POST" ? parsedBody : parsedQueryInput, isBatch, index),
						readSuccessfulResultData(envelope),
					);
					if (isBatch && Array.isArray(qualifiedResponse)) qualifiedResponse[index] = { result: { data } };
					else qualifiedResponse = { result: { data } };
				} catch {
					return reject("BAD_GATEWAY", "所属实例返回的可视化凭据无效或已过期，请重试。");
				}
			}
		}
		if (dependencies.lastReadWorkspaceBoardStore) {
			recordForwardedWorkspaceStateReads(dependencies.lastReadWorkspaceBoardStore, {
				qualifiedWorkspaceId: requestedWorkspaceId,
				procedurePaths,
				isBatch,
				qualifiedResponse,
				purgeGenerationAtRequestStart,
			});
		}
		if (dependencies.taskConversationHistoryCacheStore) {
			recordForwardedTaskConversationHistoryReads(dependencies.taskConversationHistoryCacheStore, {
				qualifiedWorkspaceId: requestedWorkspaceId,
				procedurePaths,
				isBatch,
				method,
				parsedQueryInput,
				parsedBody,
				qualifiedResponse,
				purgeGenerationAtRequestStart: historyCachePurgeGenerationAtRequestStart,
				requestOrderWatermark: historyCacheRequestOrderWatermark,
			});
		}
		await finish(upstreamJson);
		if (replaced && procedurePaths.length === 1)
			return reject("PRECONDITION_FAILED", "回执属于其他代次，投递结果未知。");
		for (const [index, path] of procedurePaths.entries()) {
			if (path !== "runtime.getPeerInstanceOriginatedTaskMessageStatus") continue;
			const parsed = peerKanbanInstanceOriginatedTaskMessageStatusRequestSchema.safeParse(
				readProcedureInputAt(parsedQueryInput, isBatch, index),
			);
			const answer = readSuccessfulResultData(readEnvelopeAt(upstreamJson, isBatch, index));
			if (parsed.success && answer) {
				const scope = {
					instanceId: target.persistentKanbanInstanceId,
					workspaceId: target.workspaceId,
					grantId: peer.grantId,
					taskId: parsed.data.taskId.trim(),
					idempotencyKey: parsed.data.idempotencyKey.trim(),
				};
				const result = await reconcileOutboundMessage(
					scope,
					peer,
					AbortSignal.timeout(3000),
					answer,
					peerConfigurationGeneration,
					priorId,
				);
				if (result === "stale") return reject("SERVICE_UNAVAILABLE", "配对配置在核对期间变化，请按原键复查。");
				if (result === "mismatch") return reject("PRECONDITION_FAILED", "回执与原发送身份不符，投递结果未知。");
				warn(result);
			}
		}
		response.writeHead(upstreamResponse.status, {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		});
		response.end(JSON.stringify(qualifiedResponse));
		return true;
	} catch (error) {
		if (error instanceof ForwardingRejection) return reject(error.code, error.message);
		if (error instanceof PeerKanbanInstanceWorkspaceIdRewriteRejectedError) {
			return reject("BAD_REQUEST", error.message);
		}
		// 任何没预料到的失败都必须以 tRPC 错误的形式交还，并且不能说成「没发生」：
		// 抛出去会被外层兜成一个纯文本 404，调用方会以为请求根本没到。
		return reject(
			"BAD_GATEWAY",
			`转发到所属实例时出错，请求的结果未确认：${error instanceof Error ? error.message : String(error)}`,
		);
	}
}
