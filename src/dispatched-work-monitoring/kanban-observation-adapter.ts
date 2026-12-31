// 监控读看板的唯一入口：把看板内部状态翻译成 observation.ts 里的类型。模块里的其他文件不得直接导入看板内部
// （由 biome 的导入限制卡住），将来换底座时只需重写这一个文件。
//
// 这里只读，并且刻意绕开会顺带写盘的入口：
// - 看板与会话：零锁、零写盘的快照读取，再叠加运行时内存里的活会话；
// - 程序化投递账本、后台执行记录：各自的纯读函数；不调用会顺带补写回执的投递队列入口；
// - 告警档案不读：仓库不变式规定它只取证、不参与判断。
//
// 开销控制：账本按文件修改时间增量读；模型探针、创建来源、约定登记都带缓存；每一步之前检查时限，
// 到点就停手，把没读到的范围写进 gaps。按卡、按会话、按执行记的缓存在每一拍读全之后清掉这一拍没碰到的键。
// 额度与用量一概不读；别人写进账本的来源名如果带着额度信息，换成不带原文的代号。

import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import pLimit from "p-limit";
import { probePersistedAgentTranscriptModelIdentityForAgentNativeConversationSession } from "../agent-session-history/persisted-agent-transcript-last-conversation-model-probe";
import {
	resolveLastAgentConversationUserHandoffObservation,
	resolveLastEffectiveAgentConversationActivityObservation,
} from "../core/agent-conversation-activity-observation";
import {
	isAgentWaitingToSelfResumeAfterUsageLimit,
	resolveAgentTurnFailureDeliveryHold,
} from "../core/agent-turn-failure-reported-by-harness";
import type {
	RuntimeBoardCard,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeTaskConversationHistoryPageRequest,
	RuntimeTaskConversationHistoryPageResponse,
	RuntimeTaskSessionSummary,
	RuntimeTaskWorkspaceGitStatusesResponse,
} from "../core/api-contract";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	isAutomaticAgentFailureContinuationWaiting,
	isParkedAwaitingDispatchedBackgroundWork,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import type { TaskCreationOrigin } from "../core/task-creation-origin-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { resolveTaskMainSessionHandoverTargetAgentId } from "../core/task-main-session-handover-contract";
import {
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordPossiblyDelivered,
	readTaskMessageInjectionLedger,
	type TaskMessageInjectionRecord,
} from "../core/task-message-injection-ledger";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { isTerminalInputBoxContention, TERMINAL_INPUT_BOX_FAILURE_NOTES } from "../core/terminal-input-box-contention";
import { listTrackedRedClaims } from "../cross-device-sync/coordination";
import { publicMainRef } from "../cross-device-sync/public-first";
import { readDeployMarker } from "../deployment/deploy-marker";
import { readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture } from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { readKanbanInstanceIdentitiesForRelationPresentation } from "../peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation";
import { listOutboundTaskMessages } from "../peer-kanban-instance-access/outbound-task-messages";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	listPairedPeerKanbanInstances,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { performPeerKanbanInstanceIngressHandshakeAsAccessor } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { createPeerKanbanInstanceIngressTrpcClient } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { hasExplicitUserStopObservationForSession } from "../state/programmatic-review-explicit-user-stop-observations";
import { readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus } from "../state/queued-task-prompt-delivery-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import {
	getThisRuntimeProcessInstanceId,
	readRuntimeProcessInstanceLiveness,
} from "../state/runtime-process-instance-heartbeat-registry";
import {
	getWorkspaceDirectoryPath,
	listWorkspaceIndexEntries,
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
} from "../state/workspace-state";
import { readTaskCommandExecutionsForObservation } from "../task-command-execution/task-command-execution-store";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess } from "../terminal/session-manager";
import {
	createWorkUnitRelationReadApi,
	readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
} from "../trpc/work-unit-relation-read-api";
import { runGit } from "../workspace/git-utils";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { safeForMonitoring } from "./monitoring-store";
import type {
	MonitoringObservation,
	ObservationGap,
	ObservationScope,
	ObservedCommandExecution,
	ObservedDelivery,
	ObservedExpectedModelRegistration,
	ObservedModel,
	ObservedOutbound,
	ObservedPendingPublication,
	ObservedSession,
	ObservedStartupPrompt,
	ObservedTask,
	ObservedTaskCreator,
	PatrolCard,
} from "./observation";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** 账本里比这更早、且已到终态的记录不再带进观察。 */
const DELIVERY_OBSERVATION_LOOKBACK_MS = 26 * HOUR_MS;
const EXPECTED_MODEL_REGISTRATION_CACHE_MS = 5 * MINUTE_MS;
const OBSERVED_MODEL_REFRESH_MS = 30 * MINUTE_MS;
const UNOBSERVED_MODEL_RETRY_MS = 5 * MINUTE_MS;
const UNRESOLVED_CREATOR_RETRY_MS = 10 * MINUTE_MS;
const GIT_READ_TIMEOUT_MS = 5_000;
const ALL_SCOPES: readonly ObservationScope[] = [
	"tasks",
	"deliveries",
	"executions",
	"publications",
	"expected_models",
	"creation_origins",
];
/** 已有最终结果的后台执行。「还在等机器证据」是中间态：结果还没出来，不能当成做完了。 */
const FINISHED_COMMAND_EXECUTION_DISPOSITIONS: ReadonlySet<string> = new Set([
	"agent_review_ready",
	"agent_judgment_required",
	"cancelled",
]);
/** 建卡记录里这些来源的模型不是系统默认值，而是有人（或创建方会话）带进来的：按「多半是指定过」处理。 */
const CREATION_MODEL_SOURCES_IMPLYING_A_REQUEST: ReadonlySet<string> = new Set(["unknown", "creator_session_model"]);

/** 约定模型登记所在的 git config 小节：`kanban.dispatchedWorkMonitoring.<创建方任务 ID>.*`。 */
export const EXPECTED_MODEL_GIT_CONFIG_SECTION_PATTERN = "^kanban\\.dispatched[wW]ork[mM]onitoring\\.";
const PENDING_PUBLICATION_REF_PREFIX = "refs/kanban-pending/";

export interface KanbanObservationAdapterDependencies {
	observeDeployFollow?: (now: number) => MonitoringObservation["deployFollow"];
	/** 运行时内存里这个项目的全部会话摘要（终端与 ACP 两路合并）；项目未加载时返回空数组。 */
	listLiveSessionSummaries: (workspaceId: string) => RuntimeTaskSessionSummary[];
	getWorkspacePathById: (workspaceId: string) => string | null;
	/**
	 * 运行时内存里此刻等用户在网页上点的发布确认请求（只在内存，不落盘）。
	 * 不提供时，发布等待一律只能报成「候选备好了、在等什么未知」。
	 */
	listPublicationConfirmationsAwaitingClick?: (
		workspaceId: string,
	) => readonly { taskId: string; candidate: string; createdAt: number }[];
	now?: () => number;
}

/** 建卡当时请求的模型。 */
export type CreationModelRequest =
	| { state: "explicit"; modelId: string }
	/** 建卡记录里有具体的模型，但来源没标成显式请求（网页建卡、从创建方会话继承）。 */
	| { state: "inferred"; modelId: string }
	| { state: "not_specified" }
	/** 没有建卡记录（老卡，或记录读不到）。 */
	| { state: "unknown" };

export interface ResolvedCreationOrigin {
	creator: ObservedTaskCreator;
	modelRequest: CreationModelRequest;
	agentExplicitlyRequested: boolean | "unknown";
	/** 读取本身失败了（不是「没有记录」）：这时创建方和请求的模型都是未知，要记缺口。 */
	readFailed: boolean;
}

/**
 * 把读到的创建来源翻译成监控要的三样东西：谁建的、建卡时请求了什么模型、有没有显式指定 agent。
 * 读取接口不抛错：关系账本读不了时它照常返回，只把记录状态标成「不可用」。那不是「没有建卡记录」，
 * 要按没读成处理（`readFailed`），由调用方记缺口。
 */
export function interpretTaskCreationOrigin(origin: TaskCreationOrigin): ResolvedCreationOrigin {
	let creator: ObservedTaskCreator = { kind: "unknown" };
	let modelRequest: CreationModelRequest = { state: "unknown" };
	let agentExplicitlyRequested: boolean | "unknown" = "unknown";
	if (origin.recordState === "recorded") {
		// 建卡当时解析出的模型及其来源。卡片上现在的模型值不能替代它——续接时运行时会把实际跑的模型回写到卡上。
		const recordedSettings = origin.resolvedStartupSettings;
		if (recordedSettings) {
			modelRequest = resolveCreationModelRequest(recordedSettings.modelId);
			agentExplicitlyRequested = recordedSettings.effectiveAgentId.source === "explicit_request";
		}
		if (origin.creator?.creatorCategory === "human_user") {
			creator = { kind: "user" };
		} else if (origin.creator?.creatorCategory === "agent") {
			const source = origin.derivationSource?.derivedFromWorkUnit;
			const session = origin.derivationSourceConversationSession;
			const originVerified =
				origin.creationOriginSource === "owning_kanban_instance_ledger" &&
				origin.derivationSource?.declaredByOtherKanbanInstanceUnverified === false;
			const trusted =
				originVerified &&
				(session?.verification === "recorded_by_kanban_runtime" ||
					session?.verification === "declared_session_observed_in_source_work_unit");
			if (source?.workUnitType === "kanban_board_card") {
				creator = {
					kind: "task",
					...(trusted && session?.kanbanTaskConversationSessionId
						? {
								conversationSessionId: session.kanbanTaskConversationSessionId,
								conversationSessionRole: session.conversationSessionRole,
							}
						: {}),
					...(!originVerified ? { originUnverified: true } : {}),
					workspaceId: origin.derivationSource?.derivedFromKanbanBoardCardCurrentWorkspaceId ?? source.workspaceId,
					taskId: source.taskId,
					taskCreatedAt: source.taskIncarnationCreatedAtEpochMs,
				};
			}
		}
	}
	return { creator, modelRequest, agentExplicitlyRequested, readFailed: origin.recordState === "unavailable" };
}

/** 后台执行是否已有最终结果。 */
export function isCommandExecutionFinished(businessDisposition: string | null): boolean {
	return businessDisposition !== null && FINISHED_COMMAND_EXECUTION_DISPOSITIONS.has(businessDisposition);
}

/**
 * 建卡记录里的模型算不算「建卡时指定过」。来源是「显式请求」的算；网页建卡和从创建方会话继承的模型，
 * 来源记成别的值，但那也是有人带进来的具体模型，按「多半指定过」处理；其余（各种默认值）算没指定。
 */
export function resolveCreationModelRequest(recordedModel: {
	value: string | null;
	source: string;
}): CreationModelRequest {
	const value = recordedModel.value?.trim() ?? "";
	if (value === "" || value === "default") {
		return { state: "not_specified" };
	}
	if (recordedModel.source === "explicit_request") {
		return { state: "explicit", modelId: value };
	}
	return CREATION_MODEL_SOURCES_IMPLYING_A_REQUEST.has(recordedModel.source)
		? { state: "inferred", modelId: value }
		: { state: "not_specified" };
}

/**
 * 账本里有没有对方原生会话接受这条消息的证据。与 `kanban task message-status` 输出里 `native_acceptance`
 * 在场的条件同口径（那段推导在命令行模块里，运行时不便导入；两边一致由测试对照保证）。
 */
export function hasNativeAcceptanceEvidence(record: TaskMessageInjectionRecord): boolean {
	if (record.claude_inbox_delivery?.nativeEventId) {
		return true;
	}
	const operation = record.codex_native_prompt_delivery_operation;
	const accepted = operation?.sendPhase === "native_accepted" ? operation : null;
	return Boolean(
		accepted?.ownedToolOutput?.accepted ??
			record.codex_native_prompt_delivery_evidence ??
			accepted?.historicalAcceptanceEvidence,
	);
}

/** 把账本里的一条投递记录翻译成观察；时间读不出来的记录返回 null。 */
export function toObservedDelivery(workspaceId: string, record: TaskMessageInjectionRecord): ObservedDelivery | null {
	const createdAt = parseIsoTime(record.created_at);
	const statusUpdatedAt = parseIsoTime(record.terminal_delivery_status_updated_at) ?? createdAt;
	if (createdAt === null || statusUpdatedAt === null) {
		return null;
	}
	const waitingForAgentIdle =
		record.terminal_delivery_status === "accepted_pending_submit_confirmation" &&
		record.agent_idle_wait_deadline_at !== undefined &&
		record.agent_idle_gate_passed_at === undefined;
	return {
		workspaceId,
		targetTaskId: record.task_id,
		// 账本里目标会话记在 attempt_id：主会话的消息是主会话 ID，侧会话的消息是侧会话 ID；旧记录没有这一项。
		targetConversationSessionId: record.attempt_id ?? record.task_id,
		source: redactDeliverySourceCarryingQuotaInformation(record.source),
		idempotencyKey: record.idempotency_key,
		contentDigest: record.prompt_sha256 || null,
		status: waitingForAgentIdle ? "waiting_for_agent_idle" : record.terminal_delivery_status,
		failureReason: record.terminal_delivery_failure_reason ?? null,
		failureDetail: isTerminalInputBoxContention(record.terminal_delivery_failure_reason)
			? (Object.values(TERMINAL_INPUT_BOX_FAILURE_NOTES).find(
					(note) => note === record.terminal_delivery_failure_detail,
				) ?? null)
			: redactTextCarryingQuotaInformation(record.terminal_delivery_failure_detail?.trim() || null),
		inputBoxBlocker: isTerminalInputBoxContention(record.terminal_delivery_failure_reason)
			? record.terminal_delivery_failure_detail === TERMINAL_INPUT_BOX_FAILURE_NOTES.draft
				? "draft"
				: "unverified"
			: undefined,
		possiblyDelivered: isTaskMessageInjectionRecordPossiblyDelivered(record),
		nativelyAccepted: hasNativeAcceptanceEvidence(record),
		lateConfirmed: record.late_delivery_confirmation !== undefined,
		possiblyHeldInRecipientInbox:
			record.terminal_delivery_status === "delivery_failed" &&
			record.claude_inbox_delivery !== undefined &&
			!record.claude_inbox_delivery.nativeEventId,
		createdAt,
		statusUpdatedAt,
	};
}

/** 失败说明是看板自己写的，正常不会带额度信息；万一带了，整句不要。 */
function redactTextCarryingQuotaInformation(text: string | null): string | null {
	return text !== null && scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed ? text : null;
}

/** 对方已经停止运行，或上一回合以报错、中断收场。 */
export function isSessionEndedOrBroken(
	facets: Pick<ReturnType<typeof resolveSessionFacets>, "liveness" | "userTurnKind">,
): boolean {
	return (
		facets.liveness === "exited" ||
		facets.liveness === "failed" ||
		facets.liveness === "interrupted" ||
		facets.userTurnKind === "error" ||
		facets.userTurnKind === "interrupted"
	);
}

/**
 * 来源名是别的程序自己起的，会原样进条目。带着额度或用量信息的换成不带原文的代号
 * （同一个来源名总是换成同一个代号，分组不受影响）。
 */
export function redactDeliverySourceCarryingQuotaInformation(source: string): string {
	return scanOutboundWorkingAgentPromptForQuotaLeakage(source).allowed
		? source
		: `redacted-source-${sha256(source).slice(0, 8)}`;
}

/** 这个运行时进程的实例标识：每次启动都不同，用来分辨心跳是不是上一个进程留下的。 */
export function readKanbanRuntimeProcessInstanceId(): string {
	return getThisRuntimeProcessInstanceId();
}

/** 另一个运行时进程是否还活着（按它自己的进程心跳判断）。 */
export async function readKanbanRuntimeProcessLiveness(
	runtimeProcessInstanceId: string,
): Promise<"live" | "dead" | "unknown"> {
	return await readRuntimeProcessInstanceLiveness(runtimeProcessInstanceId);
}

/** 最近一次本机部署的时刻；没有部署过或读不到为 null。 */
export async function readLastLocalDeploymentAt(): Promise<number | null> {
	const marker = await readDeployMarker();
	return parseIsoTime(marker?.deployedAtIso);
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function parseIsoTime(value: unknown): number | null {
	if (typeof value !== "string") {
		return null;
	}
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

interface ParsedExpectedModelSection {
	creatorTask: string | null;
	expectedModels: string[];
	expectedAgents: string[];
}

/** 解析 `git config --get-regexp` 的输出。小节名是创建方任务 ID，只作分组用；身份以 creatorTask 的值为准。 */
export function parseExpectedModelRegistrations(
	gitConfigOutput: string,
	localInstanceId: string | null,
): ObservedExpectedModelRegistration[] {
	const sections = new Map<string, ParsedExpectedModelSection>();
	for (const line of gitConfigOutput.split("\n")) {
		const separatorIndex = line.indexOf(" ");
		if (separatorIndex <= 0) {
			continue;
		}
		const name = line.slice(0, separatorIndex);
		const value = line.slice(separatorIndex + 1).trim();
		const match = /^kanban\.dispatchedworkmonitoring\.(.+)\.([a-z]+)$/iu.exec(name);
		if (!match?.[1] || !match[2] || !value) {
			continue;
		}
		const section = sections.get(match[1]) ?? { creatorTask: null, expectedModels: [], expectedAgents: [] };
		const key = match[2].toLowerCase();
		if (key === "creatortask") {
			section.creatorTask = value;
		} else if (key === "expectedmodel") {
			section.expectedModels.push(value);
		} else if (key === "expectedagent") {
			section.expectedAgents.push(value);
		}
		sections.set(match[1], section);
	}
	const registrations: ObservedExpectedModelRegistration[] = [];
	for (const section of sections.values()) {
		// `<实例 ID>/<workspaceId>/<任务 ID>@<createdAt>`
		const creator = /^([^/]+)\/([^/]+)\/([^/@]+)@(\d+)$/u.exec(section.creatorTask ?? "");
		if (!creator?.[1] || !creator[2] || !creator[3] || !creator[4]) {
			continue;
		}
		// 登记的是别的设备上的创建方：这台设备上的卡不归它管。
		if (localInstanceId === null || creator[1] !== localInstanceId) {
			continue;
		}
		const expectedModelByAgentId: Record<string, string> = {};
		for (const entry of section.expectedModels) {
			const separatorIndex = entry.indexOf(":");
			if (separatorIndex <= 0 || separatorIndex === entry.length - 1) {
				continue;
			}
			// agent 标识一律小写；登记时写成大写开头的照样认。
			expectedModelByAgentId[entry.slice(0, separatorIndex).trim().toLowerCase()] = entry
				.slice(separatorIndex + 1)
				.trim();
		}
		const expectedAgentIds = [
			...new Set(
				section.expectedAgents.map((agentId) => agentId.trim().toLowerCase()).filter((agentId) => agentId !== ""),
			),
		];
		// 模型和 agent 都没登记的小节等于没登记。
		if (Object.keys(expectedModelByAgentId).length === 0 && expectedAgentIds.length === 0) {
			continue;
		}
		registrations.push({
			creatorWorkspaceId: creator[2],
			creatorTaskId: creator[3],
			creatorTaskCreatedAt: Number(creator[4]),
			expectedModelByAgentId,
			expectedAgentIds,
		});
	}
	return registrations;
}

export interface ParsedPendingPublicationRef {
	gitDirectoryDigest: string;
	candidateCommit: string;
	committedAt: number;
}

/** 解析 `for-each-ref --format='%(refname) %(objectname) %(committerdate:unix)' refs/kanban-pending/` 的输出。 */
export function parsePendingPublicationRefs(forEachRefOutput: string): ParsedPendingPublicationRef[] {
	const refs: ParsedPendingPublicationRef[] = [];
	for (const line of forEachRefOutput.split("\n")) {
		const [refName, objectName, committedAtSeconds] = line.trim().split(" ");
		if (!refName?.startsWith(PENDING_PUBLICATION_REF_PREFIX) || !objectName) {
			continue;
		}
		// refs/kanban-pending/<引用摘要>/<git 目录摘要>/<基线>/<候选>
		const segments = refName.slice(PENDING_PUBLICATION_REF_PREFIX.length).split("/");
		const gitDirectoryDigest = segments[1];
		if (segments.length !== 4 || !gitDirectoryDigest) {
			continue;
		}
		const committedAt = Number(committedAtSeconds) * 1000;
		refs.push({
			gitDirectoryDigest,
			candidateCommit: objectName,
			committedAt: Number.isFinite(committedAt) ? committedAt : 0,
		});
	}
	return refs;
}

export function createKanbanMonitoringObserver(
	deps: KanbanObservationAdapterDependencies,
): (deadlineAt: number) => Promise<MonitoringObservation> {
	const now = deps.now ?? Date.now;
	const stopStore = createTaskConversationSessionOperationStore();
	const relationReadApi = createWorkUnitRelationReadApi({
		readRecordedInterWorkUnitRelationProjection:
			readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture,
		getWorkspacePathById: deps.getWorkspacePathById,
		readLatestNotificationSummaryTextOfTaskCard:
			readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive,
		readKanbanInstanceIdentitiesForRelationPresentation,
	});

	let cachedInstanceId: string | null = null;
	// 发件箱保留 30 天的损失标记，只有标记新增的这一拍构成新的观察缺口。
	let lastOutboxReadAt = now() - MINUTE_MS;
	const creationOriginCache = new Map<string, { origin: ResolvedCreationOrigin; resolvedAt: number }>();
	const modelCache = new Map<string, { sessionKey: string; model: ObservedModel; probedAt: number }>();
	const modelProbeFailedCacheKeys = new Set<string>();
	const ledgerCache = new Map<string, { mtimeMs: number; size: number; deliveries: ObservedDelivery[] }>();
	const expectedModelCache = new Map<string, { readAt: number; registrations: ObservedExpectedModelRegistration[] }>();
	const gitDirectoryDigestCache = new Map<string, string[]>();
	const firstSeenFinishedAtByExecutionId = new Map<string, number>();
	const firstSeenEndedAtBySessionKey = new Map<string, number>();
	const firstSeenPendingAtByCandidateKey = new Map<string, number>();
	/** 这一拍碰到过的缓存键；读全了的一拍结束时，没碰到的键清掉（卡删了、会话换代了、执行记录清了）。 */
	const touchedKeys = {
		creationOrigin: new Set<string>(),
		model: new Set<string>(),
		gitDirectoryDigest: new Set<string>(),
		finishedExecution: new Set<string>(),
		endedSession: new Set<string>(),
		pendingCandidate: new Set<string>(),
	};
	const evictUntouched = <TValue>(cache: Map<string, TValue>, touched: Set<string>): void => {
		for (const key of cache.keys()) {
			if (!touched.has(key)) {
				cache.delete(key);
			}
		}
	};

	const readInstanceId = async (): Promise<string | null> => {
		if (cachedInstanceId !== null) {
			return cachedInstanceId;
		}
		try {
			cachedInstanceId =
				(await readPersistentKanbanInstanceIdentityIfAlreadyCreated())?.persistentKanbanInstanceId ?? null;
		} catch {
			cachedInstanceId = null;
		}
		return cachedInstanceId;
	};

	const resolveCreationOrigin = async (
		workspaceId: string,
		repoPath: string,
		card: RuntimeBoardCard,
	): Promise<ResolvedCreationOrigin> => {
		const cacheKey = `${workspaceId}:${card.id}:${card.createdAt}`;
		touchedKeys.creationOrigin.add(cacheKey);
		const cached = creationOriginCache.get(cacheKey);
		// 没读成的下一拍就重试，不进缓存期：账本只是短暂不可用时不该连着十分钟都报缺口。
		if (
			cached &&
			!cached.origin.readFailed &&
			(cached.origin.creator.kind === "user" ||
				(cached.origin.creator.kind === "task" && cached.origin.creator.conversationSessionId) ||
				now() - cached.resolvedAt < UNRESOLVED_CREATOR_RETRY_MS)
		) {
			return cached.origin;
		}
		let resolved: ResolvedCreationOrigin;
		try {
			const response = await relationReadApi.getTaskCreationOrigin(
				{ workspaceId, workspacePath: repoPath },
				{ taskId: card.id, taskIncarnationCreatedAtEpochMs: card.createdAt },
			);
			resolved = interpretTaskCreationOrigin(response.taskCreationOrigin);
		} catch {
			// 创建来源读不到：按未知处理并记缺口，下一拍再试。
			resolved = {
				creator: { kind: "unknown" },
				modelRequest: { state: "unknown" },
				agentExplicitlyRequested: "unknown",
				readFailed: true,
			};
		}
		creationOriginCache.set(cacheKey, { origin: resolved, resolvedAt: now() });
		return resolved;
	};

	/** 这个项目里登记过的首轮输入（任务初始提示词）投递，按目标会话代际索引。读不到返回 null。 */
	const readStartupPromptsByIncarnationId = async (
		workspaceId: string,
	): Promise<Map<string, ObservedStartupPrompt> | null> => {
		const { snapshot, filePresentButUnreadable } =
			await readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(workspaceId);
		if (filePresentButUnreadable) {
			return null;
		}
		const byIncarnationId = new Map<string, ObservedStartupPrompt>();
		for (const entry of Object.values(snapshot.entriesByTaskId).flat()) {
			const managed = entry.managedDelivery;
			const incarnationId = managed?.targetRuntimeSessionIncarnationId;
			if (managed?.deliveryStrategy !== "session_startup" || !incarnationId) {
				continue;
			}
			const receiptStatus = managed.terminalDeliveryReceipt?.status ?? null;
			byIncarnationId.set(incarnationId, {
				state:
					receiptStatus === "delivered_and_submit_confirmed" ||
					receiptStatus === "delivered_queued_behind_active_agent_turn"
						? "accepted"
						: receiptStatus === "delivery_failed"
							? "failed"
							: "awaiting_acceptance",
				registeredAt: entry.enqueuedAt,
			});
		}
		return byIncarnationId;
	};

	const resolveObservedModel = async (
		workspaceId: string,
		card: RuntimeBoardCard,
		summary: RuntimeTaskSessionSummary,
		sessionWorkingDirectory: string,
	): Promise<ObservedModel> => {
		const nativeSessionId = summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
		const agentId = summary.agentId ?? card.agentId ?? null;
		if (agentId !== "claude") {
			return { state: "unknown", reason: "这种 agent 的转录里读不出实际模型" };
		}
		if (!nativeSessionId) {
			return { state: "unknown", reason: "会话还没有可定位的原生会话标识" };
		}
		const cacheKey = `${workspaceId}:${card.id}`;
		touchedKeys.model.add(cacheKey);
		const sessionKey = `${nativeSessionId}:${summary.runtimeSessionIncarnationId ?? ""}`;
		const cached = modelCache.get(cacheKey);
		if (cached && cached.sessionKey === sessionKey) {
			const maxAge = cached.model.state === "observed" ? OBSERVED_MODEL_REFRESH_MS : UNOBSERVED_MODEL_RETRY_MS;
			if (now() - cached.probedAt < maxAge) {
				return cached.model;
			}
		}
		// 同一个会话上一次读到过实际模型、这一次读不出来（读失败，或转录暂时读不到）：沿用上一次的值。
		// 否则已经报出的「模型不符」会因为一次读取失败被当成情况消失而关闭。
		const previouslyObserved =
			cached && cached.sessionKey === sessionKey && cached.model.state === "observed" ? cached.model : null;
		let model: ObservedModel;
		try {
			const modelId = await probePersistedAgentTranscriptModelIdentityForAgentNativeConversationSession({
				agentId,
				workspacePath: sessionWorkingDirectory,
				agentNativeConversationSessionId: nativeSessionId,
			});
			model =
				modelId === null
					? (previouslyObserved ?? { state: "unknown", reason: "转录里还没有带模型标识的 agent 输出" })
					: { state: "observed", modelId };
			modelProbeFailedCacheKeys.delete(cacheKey);
		} catch {
			model = previouslyObserved ?? { state: "unknown", reason: "读转录失败" };
			// 读失败又没有上一次的值可用（多半是运行时刚重启）：这不是「还没有模型」，是没读成，要记缺口，
			// 否则已经报出的「模型不符」会被当成情况消失。记号留到下一次读成为止，缓存期内的拍也照样记缺口。
			if (previouslyObserved === null) {
				modelProbeFailedCacheKeys.add(cacheKey);
			}
		}
		modelCache.set(cacheKey, { sessionKey, model, probedAt: now() });
		return model;
	};

	const readDeliveries = async (workspaceId: string): Promise<ObservedDelivery[]> => {
		const ledgerPath = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId));
		let fileStat: Awaited<ReturnType<typeof stat>>;
		try {
			fileStat = await stat(ledgerPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				ledgerCache.delete(workspaceId);
				return [];
			}
			throw error;
		}
		const cached = ledgerCache.get(workspaceId);
		if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size) {
			return cached.deliveries;
		}
		const records = await readTaskMessageInjectionLedger(ledgerPath);
		const deliveries = records
			.map((record) => toObservedDelivery(workspaceId, record))
			.filter((delivery): delivery is ObservedDelivery => delivery !== null);
		ledgerCache.set(workspaceId, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, deliveries });
		return deliveries;
	};

	const readExecutions = async (workspaceId: string, observedAt: number): Promise<ObservedCommandExecution[]> => {
		const records = await readTaskCommandExecutionsForObservation(workspaceId);
		return records.map((record) => {
			const finished = isCommandExecutionFinished(record.businessDisposition);
			let finishedAt: number | null = null;
			if (finished) {
				touchedKeys.finishedExecution.add(record.executionId);
				// 记录的更新时间会被后续的交回重试不断刷新，不能当「结果产生的时刻」。
				// 执行自己报告过完成时刻就用它；否则用监控第一次看到它已结束的时刻（重启后从头算，只会晚报不会误报）。
				const firstSeen = firstSeenFinishedAtByExecutionId.get(record.executionId) ?? observedAt;
				firstSeenFinishedAtByExecutionId.set(record.executionId, firstSeen);
				const reportedFinishedAt = parseIsoTime(record.progress?.finishedAt);
				// 最后更新时间只能作上界，防止重启把多日前的结果当作刚产生。
				finishedAt = Math.min(firstSeen, reportedFinishedAt ?? record.updatedAtEpochMs);
			}
			return {
				workspaceId,
				taskId: record.taskId,
				executionId: record.executionId,
				finished,
				finishedAt,
				cancelled: record.businessDisposition === "cancelled" || record.revokedAtEpochMs !== null,
				resultDelivery: record.resultDelivery?.state ?? "not_attempted",
				parkOwned: record.parkOwned,
			};
		});
	};

	const readExpectedModels = async (
		workspaceId: string,
		repoPath: string,
		instanceId: string | null,
	): Promise<ObservedExpectedModelRegistration[]> => {
		const cached = expectedModelCache.get(workspaceId);
		if (cached && now() - cached.readAt < EXPECTED_MODEL_REGISTRATION_CACHE_MS) {
			return cached.registrations;
		}
		const result = await runGit(
			repoPath,
			["config", "--local", "--get-regexp", EXPECTED_MODEL_GIT_CONFIG_SECTION_PATTERN],
			{ timeoutMs: GIT_READ_TIMEOUT_MS },
		);
		// 没有任何匹配时 git 以 1 退出，这是「没登记」，不是读取失败。
		if (!result.ok && result.exitCode !== 1) {
			throw new Error("读取约定模型登记失败");
		}
		const registrations = result.ok ? parseExpectedModelRegistrations(result.stdout, instanceId) : [];
		expectedModelCache.set(workspaceId, { readAt: now(), registrations });
		return registrations;
	};

	/** 任务工作树的 git 目录摘要（待发布引用按它归属到工作树）。 */
	const resolveGitDirectoryDigests = async (worktreePath: string): Promise<string[]> => {
		touchedKeys.gitDirectoryDigest.add(worktreePath);
		const cached = gitDirectoryDigestCache.get(worktreePath);
		if (cached) {
			return cached;
		}
		const dotGitPath = join(worktreePath, ".git");
		let gitDirectory: string;
		try {
			const dotGitStat = await stat(dotGitPath);
			if (dotGitStat.isDirectory()) {
				gitDirectory = dotGitPath;
			} else {
				const pointer = /^gitdir:\s*(.+)\s*$/mu.exec(await readFile(dotGitPath, "utf8"))?.[1];
				if (!pointer) {
					return [];
				}
				gitDirectory = isAbsolute(pointer) ? pointer : resolve(worktreePath, pointer);
			}
		} catch {
			return [];
		}
		const digests = new Set([sha256(gitDirectory)]);
		try {
			digests.add(sha256(await realpath(gitDirectory)));
		} catch {
			// 解析不了真实路径就只用字面路径。
		}
		const result = [...digests];
		gitDirectoryDigestCache.set(worktreePath, result);
		return result;
	};

	const readPendingPublications = async (
		workspaceId: string,
		repoPath: string,
		cards: readonly RuntimeBoardCard[],
		observedAt: number,
		outOfTime: () => boolean,
	): Promise<ObservedPendingPublication[]> => {
		const listing = await runGit(
			repoPath,
			["for-each-ref", "--format=%(refname) %(objectname) %(committerdate:unix)", PENDING_PUBLICATION_REF_PREFIX],
			{ timeoutMs: GIT_READ_TIMEOUT_MS },
		);
		if (!listing.ok) {
			throw new Error("读取待发布引用失败");
		}
		const refs = parsePendingPublicationRefs(listing.stdout);
		if (refs.length === 0) {
			return [];
		}
		// 「已经发布」要对着远端 main 的权威引用判断：启用了远端优先的项目有专门的引用，
		// 普通的远端跟踪引用可能被别的操作改写，也可能落后。
		const publishedMainRef = (await publicMainRef(repoPath)) ?? "refs/remotes/origin/main";
		const publications: ObservedPendingPublication[] = [];
		for (const card of cards) {
			if (outOfTime()) {
				throw new Error("这一拍超过时限，待发布引用没读完");
			}
			// 引用里只有 git 目录的摘要，没有卡号。直接在主仓里干活的卡共用同一个 git 目录，
			// 分不清候选是哪张卡的，所以不按引用归属；它们只在有确认请求（自带卡号）时才报。
			if (card.worktreeMode === "inplace") {
				continue;
			}
			const worktreePath = getTaskWorktreePath(repoPath, card.id);
			const digests = await resolveGitDirectoryDigests(worktreePath);
			const candidates = refs
				.filter((ref) => digests.includes(ref.gitDirectoryDigest))
				.sort((left, right) => right.committedAt - left.committedAt);
			for (const candidate of candidates) {
				// 一张卡可能留着好几个候选，每个都要跑一次 git：每个之前都看一眼时限。
				if (outOfTime()) {
					throw new Error("这一拍超过时限，待发布引用没读完");
				}
				// 候选已经在远端 main 里：发布早就完成，只是引用没清，不算在等。
				const contained = await runGit(
					repoPath,
					["merge-base", "--is-ancestor", candidate.candidateCommit, publishedMainRef],
					{ timeoutMs: GIT_READ_TIMEOUT_MS },
				);
				if (contained.ok) {
					continue;
				}
				// 以 1 退出才是「不在里面」；别的退出码（引用不存在、超时、仓库读不了）是没查成，不能当成还在等。
				if (contained.exitCode !== 1) {
					throw new Error("核对候选是否已发布失败");
				}
				// 看板不记录候选是什么时候备好的，提交时刻可能早得多（先提交、很久以后才准备发布）。
				// 等待从监控第一次看到这个候选算起：只会晚报，不会一出现就报成等了很久。
				const candidateKey = `${workspaceId}:${candidate.candidateCommit}`;
				touchedKeys.pendingCandidate.add(candidateKey);
				const firstSeenAt = firstSeenPendingAtByCandidateKey.get(candidateKey) ?? observedAt;
				firstSeenPendingAtByCandidateKey.set(candidateKey, firstSeenAt);
				// 同一张卡多次准备过发布时只报最新的一个候选。
				publications.push({
					workspaceId,
					taskId: card.id,
					candidateCommit: candidate.candidateCommit,
					pendingSinceAt: Math.max(candidate.committedAt, firstSeenAt),
					waitingFor: "unknown",
				});
				break;
			}
		}
		return publications;
	};

	/** 此刻等用户在网页上点的确认请求：比「只看到候选」更确切，同一张卡两样都有时以它为准。 */
	const mergeConfirmationsAwaitingClick = (
		workspaceId: string,
		inFlightTaskIds: ReadonlySet<string>,
		fromRefs: readonly ObservedPendingPublication[],
	): ObservedPendingPublication[] => {
		const awaitingClick = deps.listPublicationConfirmationsAwaitingClick?.(workspaceId) ?? [];
		const merged = new Map<string, ObservedPendingPublication>();
		for (const publication of fromRefs) {
			if (publication.taskId !== null) {
				merged.set(publication.taskId, publication);
			}
		}
		for (const confirmation of awaitingClick) {
			if (!inFlightTaskIds.has(confirmation.taskId)) {
				continue;
			}
			merged.set(confirmation.taskId, {
				workspaceId,
				taskId: confirmation.taskId,
				candidateCommit: confirmation.candidate,
				pendingSinceAt: confirmation.createdAt,
				waitingFor: "web_confirmation",
			});
		}
		return [...merged.values()];
	};

	const buildSession = async (input: {
		workspaceId: string;
		repoPath: string;
		card: RuntimeBoardCard;
		summary: RuntimeTaskSessionSummary;
		explicitStopSessionIds: Set<string> | null;
		startupPromptsByIncarnationId: ReadonlyMap<string, ObservedStartupPrompt> | null;
		observedAt: number;
	}): Promise<ObservedSession | null> => {
		const { workspaceId, repoPath, card, summary } = input;
		const facets = resolveSessionFacets(summary);
		if (facets.liveness === "none" && (summary.startedAt ?? null) === null) {
			return null;
		}
		const incarnationId = summary.runtimeSessionIncarnationId ?? null;
		const endedOrBroken = isSessionEndedOrBroken(facets);

		// 看板不记录退出时刻。快照的更新时间在退出时盖章，但之后还会被别的更新刷新，
		// 所以用监控第一次看到它已结束的时刻封顶。
		let endedSinceAt: number | null = null;
		if (endedOrBroken) {
			const sessionKey = `${workspaceId}:${summary.taskId}:${incarnationId ?? ""}`;
			touchedKeys.endedSession.add(sessionKey);
			const firstSeenEndedAt = firstSeenEndedAtBySessionKey.get(sessionKey) ?? input.observedAt;
			firstSeenEndedAtBySessionKey.set(sessionKey, firstSeenEndedAt);
			endedSinceAt = Math.min(summary.updatedAt, firstSeenEndedAt);
		}

		// 用户按 Stop 之后会话是什么样子取决于当时轮到谁：轮到 agent 时按，回合记成「被中断」；
		// 轮到用户时按，进程退出、回合类型不变。所以只要会话已结束或上一回合以报错、中断收场，都要查。
		// 整卡 Stop 会标记每条会话，显式重启只清除重启的那条。交接后卡号可能仍是前主会话的 Stop 标记。
		let explicitlyStopped: boolean | "unknown" = input.explicitStopSessionIds?.has(summary.taskId) ?? "unknown";
		if (endedOrBroken && explicitlyStopped === false) {
			explicitlyStopped = await hasExplicitUserStopObservationForSession({ workspaceId, summary }).catch(
				() => "unknown" as const,
			);
		}

		const acceptance = summary.agentConversationPromptSubmissionAcceptance ?? null;
		const reclamation = summary.agentSessionRuntimeReclamationOutcome ?? null;
		const reclaimedAt =
			reclamation &&
			reclamation.runtimeSessionIncarnationId === incarnationId &&
			reclamation.rootProcessExitConfirmed
				? (reclamation.completedAt ?? reclamation.attemptedAt)
				: null;
		// 会话记着自己实际在哪个目录里跑（工作树可能被迁过、或由别的入口指定）；没记才按卡的设置推。
		const sessionWorkingDirectory =
			summary.workspacePath ?? (card.worktreeMode === "inplace" ? repoPath : getTaskWorktreePath(repoPath, card.id));

		return {
			conversationSessionId: summary.taskId,
			incarnationId,
			turnOwner: facets.turnOwner,
			liveness: facets.liveness,
			userTurnKind: facets.userTurnKind,
			exitCode: summary.exitCode ?? null,
			startedAt: summary.startedAt ?? null,
			summaryUpdatedAt: summary.updatedAt,
			lastEffectiveActivityAt:
				resolveLastEffectiveAgentConversationActivityObservation(summary)?.observedAtMs ?? null,
			lastHandoffAt: resolveLastAgentConversationUserHandoffObservation(summary)?.observedAtMs ?? null,
			acceptance: acceptance
				? {
						state: acceptance.status,
						pendingSinceAt: acceptance.attemptedAtMs,
						belongsToCurrentIncarnation: acceptance.runtimeSessionIncarnationId === incarnationId,
					}
				: null,
			startupPrompt: (incarnationId && input.startupPromptsByIncarnationId?.get(incarnationId)) || null,
			reclaimedAt,
			// PTY host 在运行时缺席期间回收只确认根进程，不逐个复核后代。这里不授予重启资格。
			reclaimedAfterIdle:
				reclaimedAt !== null &&
				reclamation?.reclamationTrigger === "response_generation_grace_period_expired" &&
				reclamation.completedAt !== null &&
				reclamation.survivingDescendantPids.length === 0 &&
				reclamation.failureReason === null,
			endedSinceAt,
			automaticRecoveryPending:
				facets.liveness === "retrying" ||
				isAutomaticAgentFailureContinuationWaiting(summary.automaticAgentFailureContinuation) ||
				(facets.liveness === "live" && isAgentWaitingToSelfResumeAfterUsageLimit(summary, input.observedAt)),
			holdsQueuedMessagesAfterFailure:
				resolveAgentTurnFailureDeliveryHold({
					summary,
					releasedByUserAtEpochMs: null,
					usageLimitResetsAtMs: null,
					nowEpochMs: input.observedAt,
				}) !== null,
			explicitlyStopped,
			parkedOnExecutionIds: isParkedAwaitingDispatchedBackgroundWork(summary)
				? (summary.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds ?? [])
				: null,
			progressEntries: (summary.agentWorkProgressEntries ?? []).map((entry) => ({
				text: entry.progressText,
				outcome: entry.outcome,
				recordedAt: entry.recordedAt,
			})),
			observedModel: await resolveObservedModel(workspaceId, card, summary, sessionWorkingDirectory),
			// 实际力度目前没有任何观察点。
			observedReasoningEffort: { state: "unknown", reason: "没有读取实际力度的途径" },
		};
	};

	return async (deadlineAt) => {
		const observedAt = now();
		const instanceId = await readInstanceId();
		const tasks: ObservedTask[] = [];
		const deliveries: ObservedDelivery[] = [];
		const executions: ObservedCommandExecution[] = [];
		const pendingPublications: ObservedPendingPublication[] = [];
		const expectedModels: ObservedExpectedModelRegistration[] = [];
		const gaps: ObservationGap[] = [];
		const projectPathByWorkspaceId: Record<string, string> = {};
		const runtimeHome = getRuntimeHomePath();

		const addGap = (scope: ObservationScope, workspaceId: string, reason: string): void => {
			gaps.push({ scope, workspaceId, reason });
		};
		const outOfTime = (): boolean => now() >= deadlineAt;
		// 发给已经不在途的卡的消息也带上：没有规则会为它们出条目（对方不在途就没人在等），
		// 但「终态失败、后来补到原生证据」的计数要看全部。
		const collectDeliveries = async (workspaceId: string): Promise<void> => {
			try {
				for (const delivery of await readDeliveries(workspaceId)) {
					const stillPending =
						delivery.status === "waiting_for_agent_idle" ||
						delivery.status === "accepted_pending_submit_confirmation";
					// 按终态时刻截取，不按发出时刻：排了很久才失败的消息，失败是新的。
					if (stillPending || observedAt - delivery.statusUpdatedAt <= DELIVERY_OBSERVATION_LOOKBACK_MS) {
						deliveries.push(delivery);
					}
				}
			} catch {
				addGap("deliveries", workspaceId, "程序化投递账本读不到");
			}
		};
		for (const touched of Object.values(touchedKeys)) {
			touched.clear();
		}
		let partiallyRead = false;

		const workspaces = await listWorkspaceIndexEntries();
		for (const { workspaceId, repoPath } of workspaces) {
			projectPathByWorkspaceId[workspaceId] = repoPath;
			if (outOfTime()) {
				partiallyRead = true;
				for (const scope of ALL_SCOPES) {
					addGap(scope, workspaceId, "这一拍超过时限，没读到");
				}
				continue;
			}

			// 约定登记每个项目都读，包括此刻没有在途卡的：创建方可能在另一个项目里，
			// 它的登记读不到时不能下「创建方没登记」的结论。
			try {
				expectedModels.push(...(await readExpectedModels(workspaceId, repoPath, instanceId)));
			} catch {
				addGap("expected_models", workspaceId, "约定模型登记读不到");
			}

			let board: Awaited<ReturnType<typeof readRegisteredWorkspaceBoardAndSessionsReadOnly>>["board"];
			let persistedSessions: Record<string, RuntimeTaskSessionSummary>;
			try {
				const snapshot = await readRegisteredWorkspaceBoardAndSessionsReadOnly(runtimeHome, workspaceId);
				board = snapshot.board;
				persistedSessions = snapshot.sessions;
			} catch {
				partiallyRead = true;
				for (const scope of ALL_SCOPES) {
					addGap(scope, workspaceId, "看板快照读不到");
				}
				continue;
			}
			if (!board) {
				continue;
			}

			// 进行中、Review、Validation 三列的卡都可能挂着在跑的会话。
			const inFlightCards: { card: RuntimeBoardCard; column: ObservedTask["column"] }[] = [];
			for (const column of board.columns) {
				if (column.id !== "in_progress" && column.id !== "review" && column.id !== "validation") {
					continue;
				}
				for (const card of column.cards) {
					// 搁置的卡是人有意放下的；已迁出的卡归另一台设备。
					if (isTaskCardShelved(card) || isTaskCardMovedOutToPeerInstance(card)) {
						continue;
					}
					inFlightCards.push({ card, column: column.id });
				}
			}
			if (inFlightCards.length === 0) {
				// 没有在途的卡：没有规则会为这个项目出条目，但只计数的那条规则要看全部投递。
				await collectDeliveries(workspaceId);
				continue;
			}

			// 运行时内存里的会话优先；内存里只有一个从未启动过的占位、或者根本没有时，用盘上的记录。
			// 盘上的记录只在正常关停时落盘，可能还写着「进程活着」：没有活进程可认领的，先按看板自己的口径校正。
			const liveSessionById = new Map(
				deps.listLiveSessionSummaries(workspaceId).map((summary) => [summary.taskId, summary]),
			);
			// 主会话有独立的完整观察。侧会话仅取运行时确认活着的 ID，盘上旧快照不能证明存活。
			const liveSidesByTask = new Map<string, string[]>();
			for (const summary of liveSessionById.values()) {
				const metadata = summary.taskConversationSessionMetadata;
				if (
					!metadata ||
					metadata.taskConversationSessionRole === "main" ||
					resolveSessionFacets(summary).liveness !== "live"
				)
					continue;
				const ids = liveSidesByTask.get(metadata.workspaceTaskId) ?? [];
				ids.push(summary.taskId);
				liveSidesByTask.set(metadata.workspaceTaskId, ids);
			}
			const resolveSessionSummary = (conversationSessionId: string): RuntimeTaskSessionSummary | null => {
				const persisted = persistedSessions[conversationSessionId];
				return (
					resolvePreferredTaskSessionSummary(
						liveSessionById.get(conversationSessionId),
						persisted
							? reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(persisted, {
									logsReconciliation: false,
								})
							: undefined,
					) ?? null
				);
			};

			let explicitStopSessionIds: Set<string> | null = null;
			try {
				const document = await stopStore.read({ workspaceId, workspacePath: repoPath });
				explicitStopSessionIds = new Set(document.explicitlyStoppedSessionIds);
			} catch {
				explicitStopSessionIds = null;
			}
			const stoppedByTask = new Map<string, string[]>();
			for (const sessionId of explicitStopSessionIds ?? []) {
				const summary = liveSessionById.get(sessionId) ?? persistedSessions[sessionId];
				const ownerId = summary?.taskConversationSessionMetadata?.workspaceTaskId ?? sessionId;
				const stopped = stoppedByTask.get(ownerId) ?? [];
				stopped.push(sessionId);
				stoppedByTask.set(ownerId, stopped);
			}

			let startupPromptsByIncarnationId: Map<string, ObservedStartupPrompt> | null = null;
			try {
				startupPromptsByIncarnationId = await readStartupPromptsByIncarnationId(workspaceId);
			} catch {
				startupPromptsByIncarnationId = null;
			}
			if (startupPromptsByIncarnationId === null) {
				addGap("deliveries", workspaceId, "投递队列读不到，首轮输入有没有被接受是未知");
			}

			let tasksTruncated = false;
			let creationOriginReadFailed = false;
			let stopReadFailed = explicitStopSessionIds === null;
			for (const { card, column } of inFlightCards) {
				if (outOfTime()) {
					tasksTruncated = true;
					break;
				}
				// 卡已经绑定了新的主会话时只看它：旧会话的状态不能冒充现在的主会话。
				const summary = resolveSessionSummary(resolveMainTaskConversationSessionId(card));
				const agentId = summary?.agentId ?? card.agentId ?? null;
				const handover = card.taskMainSessionHandover;
				const currentHandover =
					handover &&
					handover.targetTaskConversationSessionId === summary?.taskId &&
					resolveTaskMainSessionHandoverTargetAgentId(handover.destination) === agentId
						? { modelId: handover.modelId ?? null }
						: undefined;
				const creationOrigin = await resolveCreationOrigin(workspaceId, repoPath, card);
				if (creationOrigin.readFailed) {
					creationOriginReadFailed = true;
				}
				// 没有建卡记录时只能读卡片现在的值。它是按 agent 存的：换过 agent 之后留下的旧值不算。
				const cardModelSettings = card.terminalAgentModelOverrideSettings;
				const cardModelId = cardModelSettings?.agentId === agentId ? cardModelSettings.modelId.trim() : "";
				const requestedModel =
					creationOrigin.modelRequest.state === "explicit" || creationOrigin.modelRequest.state === "inferred"
						? creationOrigin.modelRequest.modelId
						: creationOrigin.modelRequest.state === "not_specified"
							? null
							: cardModelId === "" || cardModelId === "default"
								? null
								: cardModelId;
				const session = summary
					? await buildSession({
							workspaceId,
							repoPath,
							card,
							summary,
							explicitStopSessionIds,
							startupPromptsByIncarnationId,
							observedAt,
						})
					: null;
				if (session?.explicitlyStopped === "unknown") stopReadFailed = true;
				tasks.push({
					workspaceId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					column,
					agentId,
					creator: creationOrigin.creator,
					stoppedSessionIds: explicitStopSessionIds === null ? null : (stoppedByTask.get(card.id) ?? []),
					liveSideSessionIds: liveSidesByTask.get(card.id) ?? [],
					handover: currentHandover,
					requestedModel,
					requestedModelSource:
						creationOrigin.modelRequest.state === "unknown"
							? "card_current_value"
							: creationOrigin.modelRequest.state === "inferred"
								? "creation_record_inferred"
								: "creation_record",
					agentExplicitlyRequested: creationOrigin.agentExplicitlyRequested,
					// 力度设置只对 Codex 生效；卡上留着的值对别的 agent 没有意义。
					requestedReasoningEffort: agentId === "codex" ? card.codexReasoningEffortOverride?.trim() || null : null,
					ownershipTransfer:
						resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card) !== null ? "in_transfer" : "none",
					session,
				});
			}
			if (stopReadFailed) addGap("tasks", workspaceId, "部分会话的显式 Stop 记录不可读。");
			if (creationOriginReadFailed) {
				addGap("creation_origins", workspaceId, "有的卡读不到是谁建的、建卡时请求了什么模型");
			}
			if (inFlightCards.some(({ card }) => modelProbeFailedCacheKeys.has(`${workspaceId}:${card.id}`))) {
				addGap("expected_models", workspaceId, "有的会话的转录读不了，实际模型是未知");
			}
			if (tasksTruncated) {
				partiallyRead = true;
				for (const scope of ALL_SCOPES) {
					addGap(scope, workspaceId, "这一拍超过时限，只读到一部分卡");
				}
				continue;
			}

			const inFlightTaskIds = new Set(inFlightCards.map(({ card }) => card.id));
			await collectDeliveries(workspaceId);

			try {
				for (const execution of await readExecutions(workspaceId, observedAt)) {
					if (inFlightTaskIds.has(execution.taskId)) {
						executions.push(execution);
					}
				}
			} catch {
				addGap("executions", workspaceId, "后台执行记录读不到");
			}

			if (outOfTime()) {
				partiallyRead = true;
				addGap("publications", workspaceId, "这一拍超过时限，没读到");
				continue;
			}
			let publicationsFromRefs: ObservedPendingPublication[] = [];
			try {
				publicationsFromRefs = await readPendingPublications(
					workspaceId,
					repoPath,
					inFlightCards.map(({ card }) => card),
					observedAt,
					outOfTime,
				);
			} catch {
				if (outOfTime()) {
					partiallyRead = true;
				}
				addGap("publications", workspaceId, "待发布引用读不到，或没来得及读完");
			}
			try {
				pendingPublications.push(
					...mergeConfirmationsAwaitingClick(workspaceId, inFlightTaskIds, publicationsFromRefs),
				);
			} catch {
				pendingPublications.push(...publicationsFromRefs);
				addGap("publications", workspaceId, "网页确认请求读不到");
			}
		}

		// 只在读全了的一拍清缓存：没读到的卡不等于不在了，清掉它们的「第一次看到」会把等待时间从头算。
		if (!partiallyRead) {
			evictUntouched(creationOriginCache, touchedKeys.creationOrigin);
			evictUntouched(modelCache, touchedKeys.model);
			evictUntouched(gitDirectoryDigestCache, touchedKeys.gitDirectoryDigest);
			evictUntouched(firstSeenFinishedAtByExecutionId, touchedKeys.finishedExecution);
			evictUntouched(firstSeenEndedAtBySessionKey, touchedKeys.endedSession);
			evictUntouched(firstSeenPendingAtByCandidateKey, touchedKeys.pendingCandidate);
		}

		const outbound = await listOutboundTaskMessages({}, { includeReadStatus: true }).catch(() => null);
		if (!outbound || outbound.coverage === "unavailable") {
			addGap("deliveries", "outbound", "本拍读不到跨设备发件记录。");
		} else {
			if (outbound.coverage === "gap") {
				const { truncatedAt, recoveredAt, missedAt } = outbound;
				if (outbound.partial || (!truncatedAt && !recoveredAt && !missedAt))
					addGap("deliveries", "outbound", "本拍有损坏的跨设备发件记录，仅读到部分条目。");
				if (truncatedAt && truncatedAt > lastOutboxReadAt)
					addGap("deliveries", "outbound", "跨设备发件记录超过保留上限，早期条目已截断。");
				if (recoveredAt && recoveredAt > lastOutboxReadAt)
					addGap("deliveries", "outbound", "跨设备发件记录刚从损坏中恢复，部分条目可能缺失。");
				if (missedAt && missedAt > lastOutboxReadAt) addGap("deliveries", "outbound", "有新的跨设备发件未能记账。");
			}
			lastOutboxReadAt = Math.max(
				observedAt,
				outbound.truncatedAt ?? 0,
				outbound.recoveredAt ?? 0,
				outbound.missedAt ?? 0,
			);
		}
		return {
			// 后发成功可核销早先的失败，不能只读 unresolved。只投影规则需要的字段，排除授权标识和原始 key。
			outbound: outbound?.items
				.filter((row) => !row.redacted)
				.map(
					(row): ObservedOutbound => ({
						id: row.id,
						instanceId: row.instanceId,
						workspaceId: row.workspaceId,
						taskId: row.taskId,
						attemptId: row.attemptId,
						expectedCreatedAt: row.expectedCreatedAt,
						sender: row.sender,
						actorHash: row.actorHash,
						promptSha256: row.promptSha256,
						preparedAt: row.preparedAt,
						updatedAt: row.updatedAt,
						status: row.status,
						failure: row.failure,
						failureDetail: row.failureDetail,
					}),
				),
			observedAt,
			instanceId,
			projectPathByWorkspaceId,
			tasks,
			deliveries,
			executions,
			deployFollow: deps.observeDeployFollow?.(observedAt),
			pendingPublications,
			expectedModels,
			gaps,
		};
	};
}

type Scope = { workspaceId: string; workspacePath: string };
export type PatrolReads = {
	readHistory: (
		scope: Scope,
		input: RuntimeTaskConversationHistoryPageRequest,
	) => Promise<RuntimeTaskConversationHistoryPageResponse>;
	readGit: (scope: Scope, taskIds: string[]) => Promise<RuntimeTaskWorkspaceGitStatusesResponse>;
};
function assistantTail(page: RuntimeTaskConversationHistoryPageResponse | null, createdAt: number) {
	if (
		!page ||
		page.availability === "unavailable" ||
		(page.taskIncarnationCreatedAtEpochMs != null && page.taskIncarnationCreatedAtEpochMs !== createdAt)
	)
		return undefined;
	const last = [...page.messages].reverse().find((m) => m.role === "assistant" || m.role === "user");
	return last?.role === "assistant" && last.createdAt >= createdAt ? last : undefined;
}

// 任一字段可疑时整张卡只保留结构化事实。先检查原文，避免截短后丢失判定依据。
function patrolText(
	page: RuntimeTaskConversationHistoryPageResponse | null,
	createdAt: number,
	outcome?: string,
	text?: string,
) {
	const reply = assistantTail(page, createdAt);
	if (!safeForMonitoring(text ?? "") || !safeForMonitoring(reply?.content ?? "")) return { redacted: true };
	return {
		assistant: reply?.content.slice(-600),
		assistantAt: reply?.createdAt,
		progress: outcome && text ? `${text.slice(-200)} [${outcome}]` : undefined,
	};
}

function waitingForPatrol(session: Pick<ObservedSession, "liveness" | "turnOwner">) {
	return (
		(session.turnOwner === "user" && session.liveness === "live") ||
		session.liveness === "exited" ||
		session.liveness === "failed" ||
		session.liveness === "interrupted"
	);
}

// 与 cross-device-sync 查看认领时一致，主仓检出的分支优先。分离 HEAD 时沿用默认基线。
async function readPatrolClaims(workspacePath: string) {
	const head = await runGit(workspacePath, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
		timeoutMs: GIT_READ_TIMEOUT_MS,
	});
	return listTrackedRedClaims(workspacePath, head.ok && head.stdout.trim() ? head.stdout.trim() : "main");
}

export async function readLocalPatrolCards(o: MonitoringObservation, deps: PatrolReads, signal: AbortSignal) {
	const result: PatrolCard[] = [];
	for (const [workspaceId, workspacePath] of Object.entries(o.projectPathByWorkspaceId)) {
		const tasks = o.tasks.filter(
			(t) =>
				t.workspaceId === workspaceId &&
				t.session &&
				waitingForPatrol(t.session) &&
				!t.session.automaticRecoveryPending &&
				t.session.explicitlyStopped === false &&
				t.ownershipTransfer === "none",
		);
		if (!tasks.length) continue;
		signal.throwIfAborted();
		const scope = { workspaceId, workspacePath };
		const [git, claims] = await Promise.all([
			deps
				.readGit(
					scope,
					tasks.map((t) => t.taskId),
				)
				.catch(() => null),
			readPatrolClaims(workspacePath).catch(() => null),
		]);
		for (const t of tasks) {
			signal.throwIfAborted();
			const s = t.session;
			if (!s) continue;
			const history = await deps
				.readHistory(scope, {
					workspaceTaskId: t.taskId,
					taskConversationSessionId: s.conversationSessionId,
					primaryMessageLimit: 4,
					detailLevel: "full",
				})
				.catch(() => null);
			signal.throwIfAborted();
			const progress = s.progressEntries.at(-1);
			result.push({
				workspaceId,
				taskId: t.taskId,
				createdAt: t.taskCreatedAt,
				sessionId: s.conversationSessionId,
				column: t.column,
				turnOwner: s.turnOwner,
				liveness: s.liveness,
				background: o.gaps.some((g) => g.workspaceId === workspaceId && g.scope === "executions")
					? null
					: o.executions.filter((e) => e.workspaceId === workspaceId && e.taskId === t.taskId && !e.finished)
							.length,
				stopped: false,
				...patrolText(history, t.taskCreatedAt, progress?.outcome, progress?.text),
				gitAhead: git?.taskWorkspaceGitStatuses[t.taskId]?.commitsAheadOfBaseRef ?? null,
				claims: claims
					?.filter((c) => c.status === "claimed")
					.slice(0, 8)
					.map((c) => ({
						sha: c.redCommitSha,
						status: c.leaseExpiresAtEpochMs > o.observedAt ? "claimed" : "expired",
					})),
			});
		}
	}
	return result;
}

export async function hasPatrolPeers(): Promise<boolean> {
	// 只读配对目录，不握手。目录本身不可读时让采集器记录缺口。
	return listPairedPeerKanbanInstances().then(
		(peers) => peers.length > 0,
		() => true,
	);
}

type PatrolPeerClient = ReturnType<typeof createPeerKanbanInstanceIngressTrpcClient>;

async function readPeerWaitingCard(
	client: PatrolPeerClient,
	sessionClient: PatrolPeerClient,
	card: RuntimeCrossProjectTaskSwitcherEntry,
	sessionId: string,
	workspaceId: string,
	qualifiedId: string,
	signal: AbortSignal,
): Promise<PatrolCard | "active" | null> {
	signal.throwIfAborted();
	const { taskId, createdAt, columnId } = card;
	// getTaskConversationSession 同时提供该会话的 Stop 标记和历史，无需再单独拉一页转录。
	const [p, session] = await Promise.all([
		client.runtime.getTaskLongRunningProgressSnapshot.query(
			{ taskId, expectedTaskIncarnationCreatedAtEpochMs: createdAt },
			{ signal },
		),
		sessionClient.runtime.getTaskConversationSession.query(
			{ taskId, taskConversationSessionId: sessionId },
			{ signal },
		),
	]);
	signal.throwIfAborted();
	if (
		p.workspaceId !== workspaceId ||
		p.taskId !== taskId ||
		p.taskIncarnationCreatedAtEpochMs !== createdAt ||
		p.freshness.status !== "live" ||
		p.taskColumn !== columnId ||
		session.summary?.taskId !== sessionId ||
		session.taskConversationSessionExplicitlyStopped === undefined ||
		(session.history.taskIncarnationCreatedAtEpochMs != null &&
			session.history.taskIncarnationCreatedAtEpochMs !== createdAt)
	)
		throw new Error("对端归属、时效或停止状态无法核实");
	if (session.taskConversationSessionExplicitlyStopped || p.liveStatus.liveness === "none") return null;
	// 与本机巡查同口径：触限后 Claude 自己在等恢复，不算没人管。卡片条目不带失败记录，要到这里读到会话摘要才判断得了。
	if (
		!waitingForPatrol(p.liveStatus) ||
		(p.liveStatus.liveness === "live" && isAgentWaitingToSelfResumeAfterUsageLimit(session.summary, Date.now()))
	)
		return "active";
	const progress = p.turnProgress.currentTurnEntries.at(-1) ?? p.turnProgress.earlierEntries.at(-1);
	return {
		workspaceId: qualifiedId,
		taskId,
		createdAt,
		sessionId,
		column: columnId,
		turnOwner: p.liveStatus.turnOwner,
		liveness: p.liveStatus.liveness,
		stopped: false,
		...patrolText(session.history, createdAt, progress?.outcome, progress?.progressText),
		gitAhead: null,
		background: p.backgroundExecutions.filter((e) => e.activity !== "history" && e.launchState !== "exited").length,
	};
}

// 只走对端只读白名单。实例限定的 workspaceId 只用来标记材料，从不传给本机存储。
export async function readPeerPatrolCards(
	parent: AbortSignal,
): Promise<{ cards: PatrolCard[]; gaps: string[]; active?: string[] }> {
	parent.throwIfAborted();
	const records = await listPairedPeerKanbanInstanceRecordsWithAccessToken().catch(() => null);
	if (!records) return { cards: [], gaps: ["unknown"] };
	const cards: PatrolCard[] = [];
	const active: string[] = [];
	const pending = new Set(records.map((r) => r.persistentKanbanInstanceId));
	const gaps = new Set<string>();
	const requestTimeoutMs = 3000;
	// 对端的总预算独立于本机。项目和卡片的并发上限由所有对端共享。
	const signal = AbortSignal.any([parent, AbortSignal.timeout(20_000)]);
	const projects = pLimit(3);
	const tasks = pLimit(4);
	const peers = pLimit(2);
	const collect = peers.map(records, async (record) => {
		const { persistentKanbanInstanceId } = record;
		const fail = () => {
			gaps.add(persistentKanbanInstanceId);
		};
		try {
			signal.throwIfAborted();
			const endpoint = buildOutboundEndpointFromPairedPeerRecord(record);
			const handshake = await performPeerKanbanInstanceIngressHandshakeAsAccessor(endpoint, {
				requestTimeoutMs,
				signal,
			});
			if (handshake.owningPersistentKanbanInstanceId !== persistentKanbanInstanceId) throw new Error("实例不匹配");
			const catalog = createPeerKanbanInstanceIngressTrpcClient(endpoint, { requestTimeoutMs }).projects;
			// 取全部时段的卡片摘要，避免按最近活动时间截断长期等待，也避免读取整板题面与会话。
			const snapshot = await catalog.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon.query(
				{ activityHorizon: "all_time" },
				{ signal },
			);
			if (snapshot.activityHorizonMs !== null) throw new Error("对端未返回全部时间范围");
			// 全时段查询可能用空数组表示单项目读取失败。空项目需补读有完整性标记的入口核实。
			const empty = snapshot.projects.filter((p) => p.crossProjectTaskSwitcherEntries.length === 0);
			if (empty.length) {
				const check = await catalog.getAllProjectsTaskGroupQuerySnapshot
					.query({ recentDays: 7 }, { signal })
					.catch(() => null);
				if (
					empty.some(
						(p) =>
							!check?.projects.some(
								(q) =>
									q.workspaceId === p.workspaceId &&
									q.taskEntriesReadStatus === "complete" &&
									q.crossProjectTaskSwitcherEntries.length === 0,
							),
					)
				)
					fail();
			}
			await projects.map(snapshot.projects, async ({ workspaceId, crossProjectTaskSwitcherEntries }) => {
				if (signal.aborted || !/^[a-z0-9-]+$/u.test(workspaceId)) return fail();
				const qualifiedId = buildPeerKanbanInstanceQualifiedWorkspaceId({
					persistentKanbanInstanceId,
					workspaceId,
				});
				const waiting: { card: RuntimeCrossProjectTaskSwitcherEntry; sessionId: string; key: string }[] = [];
				for (const card of crossProjectTaskSwitcherEntries) {
					if (
						!["in_progress", "review", "validation"].includes(card.columnId) ||
						isTaskCardShelved(card) ||
						resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(card) ||
						card.liveness === "none"
					)
						continue;
					const sessionId = card.taskConversationSessionActivityObservations?.find(
						(s) => s.role === "main",
					)?.sessionId;
					if (!sessionId) {
						fail();
						continue;
					}
					const key = JSON.stringify([qualifiedId, card.taskId, card.createdAt, sessionId]);
					// 忙碌和自动续跑只保留未核销承诺的归属，不占用模型巡查名额。
					if (
						!waitingForPatrol(card) ||
						isAutomaticAgentFailureContinuationWaiting(card.automaticAgentFailureContinuation)
					)
						active.push(key);
					else waiting.push({ card, sessionId, key });
				}
				if (!waiting.length) return;
				const scoped = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
				const client = createPeerKanbanInstanceIngressTrpcClient(endpoint, { workspaceId, requestTimeoutMs });
				// 精确 Stop 只能由详情入口证明，该接口没有历史条数参数，单独给大页传输预留时间。
				const sessionClient = createPeerKanbanInstanceIngressTrpcClient(endpoint, {
					workspaceId,
					requestTimeoutMs: 8_000,
				});
				const git = await client.workspace.getTaskWorkspaceGitStatuses
					.query({ taskIds: waiting.map(({ card }) => card.taskId) }, { signal: scoped })
					.catch(() => {
						fail();
						return null;
					});
				await tasks.map(waiting, async ({ card, sessionId, key }) => {
					try {
						const result = await readPeerWaitingCard(
							client,
							sessionClient,
							card,
							sessionId,
							workspaceId,
							qualifiedId,
							scoped,
						);
						if (result === "active") active.push(key);
						else if (result) {
							result.gitAhead = git?.taskWorkspaceGitStatuses[result.taskId]?.commitsAheadOfBaseRef ?? null;
							cards.push(result);
						}
					} catch {
						fail();
					}
				});
			});
		} catch {
			fail();
		} finally {
			pending.delete(persistentKanbanInstanceId);
		}
	});
	await Promise.race([
		collect,
		new Promise<void>((resolve) => {
			if (signal.aborted) resolve();
			else signal.addEventListener("abort", () => resolve(), { once: true });
		}),
	]);
	parent.throwIfAborted();
	// 并行响应先后不应改变巡查的轮转顺序。
	cards.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId) || a.taskId.localeCompare(b.taskId));
	return { cards, gaps: [...new Set([...gaps, ...pending])], ...(active.length ? { active } : {}) };
}

export interface ResolvedSupervisionWorkspace {
	workspaceId: string;
	repoPath: string;
}

export interface ResolvedSupervisionTask {
	workspaceId: string;
	taskId: string;
	taskCreatedAt: number;
}

export interface ResolvedSupervisionSession extends ResolvedSupervisionTask {
	conversationSessionId: string;
	conversationSessionRole: "main" | "side";
}

export interface SupervisionEntityResolver {
	resolveWorkspace(locator: { workspaceId?: string; projectPath?: string }): Promise<ResolvedSupervisionWorkspace>;
	resolveTask(locator: {
		workspaceId?: string;
		projectPath?: string;
		taskId: string;
		expectedTaskCreatedAt?: number;
	}): Promise<ResolvedSupervisionTask>;
	resolveTaskSession(locator: {
		workspaceId?: string;
		projectPath?: string;
		taskId: string;
		conversationSessionId: string;
		expectedTaskCreatedAt?: number;
	}): Promise<ResolvedSupervisionSession>;
	/** 写入终端前复核监督方卡片与会话当前是否仍具接收资格：区分永久失效（删卡/代次/交接/迁出）与可逆暂停（搁置/Stop/暂移出列）。 */
	checkRecipientEligibility?(recipient: {
		workspaceId: string;
		taskId: string;
		taskCreatedAt: number;
		conversationSessionId: string;
		conversationSessionRole: "main" | "side";
	}): Promise<"eligible" | "deferred" | "ineligible" | "indeterminate">;
}

/** 只读解析已登记的本机项目、任务代次和会话角色；绝不隐式新增项目或修改任何看板文件。 */
export function createKanbanSupervisionEntityResolver(deps: {
	listLiveSessionSummaries: (workspaceId: string) => RuntimeTaskSessionSummary[];
	getWorkspacePathById: (workspaceId: string) => string | null;
}): SupervisionEntityResolver {
	const normalizePath = async (rawPath: string): Promise<string> => {
		const absolute = resolve(rawPath);
		return await realpath(absolute).catch(() => absolute);
	};

	const resolveWorkspace: SupervisionEntityResolver["resolveWorkspace"] = async (locator) => {
		const workspaceId = locator.workspaceId?.trim();
		const projectPath = locator.projectPath?.trim();
		if (workspaceId?.includes("~")) {
			throw new Error("监控订阅只支持本机项目，不接受跨实例限定项目 ID。");
		}
		const entries = await listWorkspaceIndexEntries();
		if (workspaceId) {
			const entry = entries.find((candidate) => candidate.workspaceId === workspaceId);
			const repoPath = entry?.repoPath ?? deps.getWorkspacePathById(workspaceId);
			if (!repoPath) {
				throw new Error(`未找到已登记的本机项目：${workspaceId}。`);
			}
			return { workspaceId, repoPath };
		}
		if (!projectPath) {
			throw new Error("缺少项目定位：请提供 workspaceId 或 projectPath。");
		}
		const normalizedRequested = await normalizePath(projectPath);
		for (const entry of entries) {
			if ((await normalizePath(entry.repoPath)) === normalizedRequested) {
				return { workspaceId: entry.workspaceId, repoPath: entry.repoPath };
			}
		}
		throw new Error(`项目尚未登记在本机看板中，无法建立监控订阅：${projectPath}。`);
	};

	const loadCardAndSessions = async (workspaceId: string, taskId: string, expectedTaskCreatedAt?: number) => {
		const snapshot = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId);
		if (!snapshot.board) {
			throw new Error(`项目 ${workspaceId} 的看板快照不可用，无法核对任务 ${taskId}。`);
		}
		const card = snapshot.board.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === taskId);
		if (!card) {
			throw new Error(`项目 ${workspaceId} 中未找到任务 ${taskId}。`);
		}
		if (expectedTaskCreatedAt !== undefined && card.createdAt !== expectedTaskCreatedAt) {
			throw new Error(`任务 ${taskId} 的创建代次不匹配（期望 ${expectedTaskCreatedAt}，实际 ${card.createdAt}）。`);
		}
		return { card, persistedSessions: snapshot.sessions };
	};

	return {
		resolveWorkspace,
		async resolveTask(locator) {
			const workspace = await resolveWorkspace(locator);
			const { card } = await loadCardAndSessions(
				workspace.workspaceId,
				locator.taskId,
				locator.expectedTaskCreatedAt,
			);
			return {
				workspaceId: workspace.workspaceId,
				taskId: card.id,
				taskCreatedAt: card.createdAt,
			};
		},
		async resolveTaskSession(locator) {
			const workspace = await resolveWorkspace(locator);
			const { card, persistedSessions } = await loadCardAndSessions(
				workspace.workspaceId,
				locator.taskId,
				locator.expectedTaskCreatedAt,
			);
			const mainSessionId = resolveMainTaskConversationSessionId(card);
			if (locator.conversationSessionId === mainSessionId) {
				return {
					workspaceId: workspace.workspaceId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					conversationSessionId: mainSessionId,
					conversationSessionRole: "main",
				};
			}
			const liveSummary = deps
				.listLiveSessionSummaries(workspace.workspaceId)
				.find((summary) => summary.taskId === locator.conversationSessionId);
			const summary = liveSummary ?? persistedSessions[locator.conversationSessionId] ?? null;
			const metadata = summary?.taskConversationSessionMetadata;
			if (metadata && metadata.workspaceTaskId === card.id && metadata.taskConversationSessionRole !== "main") {
				return {
					workspaceId: workspace.workspaceId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					conversationSessionId: locator.conversationSessionId,
					conversationSessionRole: "side",
				};
			}
			throw new Error(`会话 ${locator.conversationSessionId} 不是任务 ${card.id} 的当前主会话或已登记侧会话。`);
		},
		async checkRecipientEligibility(recipient) {
			if (recipient.workspaceId.includes("~")) return "ineligible";
			let snapshot: Awaited<ReturnType<typeof readRegisteredWorkspaceBoardAndSessionsReadOnly>>;
			try {
				snapshot = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
					getRuntimeHomePath(),
					recipient.workspaceId,
				);
			} catch {
				return "indeterminate";
			}
			if (!snapshot.board) return "indeterminate";
			let foundCard: RuntimeBoardCard | null = null;
			let foundColumnId: string | null = null;
			for (const column of snapshot.board.columns) {
				const matched = column.cards.find((candidate) => candidate.id === recipient.taskId);
				if (matched) {
					foundCard = matched;
					foundColumnId = column.id;
					break;
				}
			}
			if (!foundCard || foundCard.createdAt !== recipient.taskCreatedAt) return "ineligible";
			if (isTaskCardMovedOutToPeerInstance(foundCard)) return "ineligible";
			if (resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(foundCard) !== null) return "ineligible";
			const mainSessionId = resolveMainTaskConversationSessionId(foundCard);
			if (recipient.conversationSessionRole === "main") {
				if (mainSessionId !== recipient.conversationSessionId) return "ineligible";
			} else {
				if (mainSessionId === recipient.conversationSessionId) return "ineligible";
				const liveSide = deps
					.listLiveSessionSummaries(recipient.workspaceId)
					.find((summary) => summary.taskId === recipient.conversationSessionId);
				const sideSummary = liveSide ?? snapshot.sessions[recipient.conversationSessionId] ?? null;
				const sideMeta = sideSummary?.taskConversationSessionMetadata;
				if (
					!sideMeta ||
					sideMeta.workspaceTaskId !== foundCard.id ||
					sideMeta.taskConversationSessionRole === "main"
				) {
					return "ineligible";
				}
			}
			// 卡片已进入 done（已结案）按永久失效处理；backlog 或搁置（shelved）为可逆暂停，走 deferred 保留跨日恢复。
			if (foundColumnId === "done") return "ineligible";
			if (foundColumnId !== "in_progress" && foundColumnId !== "review" && foundColumnId !== "validation") {
				return "deferred";
			}
			if (isTaskCardShelved(foundCard)) return "deferred";
			let workspacePath = deps.getWorkspacePathById(recipient.workspaceId);
			if (!workspacePath) {
				try {
					const entries = await listWorkspaceIndexEntries();
					workspacePath = entries.find((e) => e.workspaceId === recipient.workspaceId)?.repoPath ?? null;
				} catch {
					return "indeterminate";
				}
			}
			if (!workspacePath) return "indeterminate";
			try {
				const stopDoc = await createTaskConversationSessionOperationStore().read({
					workspaceId: recipient.workspaceId,
					workspacePath,
				});
				if (stopDoc.explicitlyStoppedSessionIds.includes(recipient.conversationSessionId)) {
					return "deferred";
				}
			} catch {
				return "indeterminate";
			}
			return "eligible";
		},
	};
}
