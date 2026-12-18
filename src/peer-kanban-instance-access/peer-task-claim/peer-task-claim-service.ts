import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { type TRPCClient, TRPCClientError } from "@trpc/client";
import { z } from "zod";
import { loadRuntimeConfig } from "../../config/runtime-config";
import {
	type RuntimeBoardCard,
	type RuntimeBoardColumnId,
	type RuntimeProjectAddRequest,
	type RuntimeProjectAddResponse,
	type RuntimeTaskAgentPermissionMode,
	type RuntimeTaskSessionSummary,
	runtimeBoardCardSchema,
	runtimeBoardColumnIdSchema,
	runtimeTaskSessionSummarySchema,
} from "../../core/api-contract";
import { normalizeGitRemoteUrlForRepositoryMatching } from "../../core/git-remote-repository-identity";
import type {
	PeerTaskClaimInitiator,
	RuntimeTaskPeerInstanceOwnershipTransfer,
	TaskCopiedFromPeerInstanceSourceReconciliation,
	TaskPeerClaimedTaskTerminalKind,
} from "../../core/peer-task-claim-contract";
import {
	isPeerTaskClaimRecordAwaitingCopyReconciliation,
	isPeerTaskClaimRecordSettled,
	type PeerTaskClaimCopyReconciliation,
	type PeerTaskClaimExportTaskCapsuleRequest,
	type PeerTaskClaimExportTaskCapsuleResponse,
	type PeerTaskClaimImportOfflineCapsuleRequest,
	type PeerTaskClaimImportOfflineCapsuleResponse,
	type PeerTaskClaimInitiatorLedgerActorEnvelope,
	type PeerTaskClaimNativeConversationDivergence,
	type PeerTaskClaimPreviewRequest,
	type PeerTaskClaimPreviewResponse,
	type PeerTaskClaimRecord,
	type PeerTaskClaimSourceTaskCreationOrigin,
	type PeerTaskClaimStartRequest,
	type PeerTaskClaimStartResponse,
	type PeerTaskClaimSyncTerminalStatesToSourcesRequest,
	type PeerTaskClaimSyncTerminalStatesToSourcesResponse,
	peerTaskClaimSourceRelationNeighborhoodSnapshotSchema,
} from "../../core/peer-task-claim-local-contract";
import {
	MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE,
	MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES,
	type PeerTaskReleaseCancelResponse,
	type PeerTaskReleaseCommitResponse,
	type PeerTaskReleaseMaterialManifest,
	type PeerTaskReleaseNotice,
	type PeerTaskReleasePreviewResponse,
	type PeerTaskReleaseStatus,
} from "../../core/peer-task-claim-protocol-contract";
import { resolveTaskAgentPermissionModeFromLegacyAutonomousFlag } from "../../core/task-agent-permission-mode";
import { type TaskClosureOutcome, taskClosureRecordSchema } from "../../core/task-closure-contract";
import {
	buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead,
	PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND,
	type TaskCreationOrigin,
	taskCreationOriginSchema,
} from "../../core/task-creation-origin-contract";
import { createUniqueTaskId } from "../../core/task-id";
import { resolveMainTaskConversationSessionId } from "../../core/task-main-conversation-session-binding";
import type { GetRelationNeighborhoodSummaryResponse } from "../../core/work-unit-relation-read-api-contract";
import { publicMainRef } from "../../cross-device-sync/public-first";
import { recordTaskCreationOriginImportedAtPeerInstanceClaimWithoutBlocking } from "../../inter-work-unit-relation-ledger/task-creation-origin-imported-at-peer-instance-claim-event-recording";
import { previewExplicitProjectRegistration } from "../../projects/explicit-project-registration";
import { resolveProjectInputPath } from "../../projects/project-path";
import {
	getThisRuntimeProcessInstanceId,
	readLiveRuntimeProcessInstanceIds,
} from "../../state/runtime-process-instance-heartbeat-registry";
import { writeTaskCardPeerInstanceOwnershipTransfer } from "../../state/task-peer-instance-ownership-transfer-card-writes";
import {
	allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable,
	buildTaskMutationIntentForKanbanRuntimeSystemComponent,
} from "../../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceBoardById,
	mutateWorkspaceState,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../../state/workspace-state";
import { ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard } from "../../state/workspace-task-execution-fence-registries";
import {
	withTaskClosureLifecycleLocks,
	writeTaskClosureHistoryRecord,
} from "../../task-closure/task-closure-operation-store";
import type { RuntimeAppRouter } from "../../trpc/app-router";
import type { PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort } from "../../trpc/work-unit-relation-assertion-write-api";
import { runGit } from "../../workspace/git-utils";
import {
	fetchVerifiedGitBundleIntoRefNamespace,
	verifyGitWorkingStateMatchesTrees,
} from "../../workspace/git-working-state-transfer";
import { removeTaskScratchDirectory } from "../../workspace/task-scratch-directory";
import {
	deleteTaskWorktree,
	ensureTaskWorktreeIfDoesntExist,
	getTaskWorkspacePathInfo,
} from "../../workspace/task-worktree";
import { isHarnessNativeConversationDivergedError } from "../harness-portability/harness-portability-errors";
import {
	getDefaultHarnessPortabilityAdapterRegistry,
	type HarnessPortabilityAdapterRegistry,
} from "../harness-portability/harness-portability-registry";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	findPairedPeerKanbanInstanceRecordWithAccessToken,
} from "../paired-peer-kanban-instance-store";
import { onPeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access-token-rejection-observation";
import { registerPeerInstanceBecameReachableListener } from "../peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
	type PeerKanbanInstanceIngressEndpoint,
	PeerKanbanInstanceIngressRejectedRequestError,
} from "../peer-kanban-instance-ingress-outbound-client";
import {
	importPeerTaskPlansArchive,
	PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
} from "../peer-task-native-conversation/peer-task-claude-plans-transfer";
import type { CollectTaskMainSessionHandoverMaterialForPeerTaskFallback } from "../peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
	type PeerTaskMainSessionFallbackHandoverMaterial,
	peerTaskMainSessionFallbackHandoverMaterialSchema,
} from "../peer-task-native-conversation/peer-task-main-session-fallback-handover-material";
import {
	buildPeerTaskImportedSessionSummaries,
	type ImportedPeerTaskNativeConversation,
	importPeerTaskNativeConversationArchive,
	resolvePeerTaskFormerMainTargetSessionId,
} from "../peer-task-native-conversation/peer-task-native-conversation-transfer";
import {
	deletePeerTaskClaimTurnCheckpointStagingRefs,
	excludeImportedTurnCheckpointsConflictingWithLocalRefs,
	fetchPeerTaskTurnCheckpointBundleIntoClaimStaging,
	PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
	type PeerTaskImportedTurnCheckpointCommits,
	publishPeerTaskTurnCheckpointsFromClaimStaging,
	readTurnCheckpointCommitsOfTargetSessions,
} from "../peer-task-native-conversation/peer-task-turn-checkpoint-transfer";
import { supportedPortableArchiveCompressionEncodings } from "../peer-task-native-conversation/portable-file-set-archive";
import { computePeerTaskReleaseManifestSha256 } from "../peer-task-release/peer-task-release-journal";
import type { PeerInstanceClaimExploratoryFindingsImporter } from "../peer-task-side-stores/peer-task-exploratory-findings-transfer";
import {
	importPeerTaskScratchDirArchive,
	PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
} from "../peer-task-side-stores/peer-task-scratch-dir-transfer";
import {
	importPeerTaskSideStoreArchive,
	type PeerTaskSideStoreTransfer,
	SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
} from "../peer-task-side-stores/peer-task-side-store-transfer";
import { createPeerTaskSideStoreTransfers } from "../peer-task-side-stores/peer-task-side-store-transfers";
import { readOrCreatePersistentKanbanInstanceIdentity } from "../persistent-kanban-instance-identity-store";
import {
	exportTaskCapsuleV1,
	sanitizeTaskClosureRecordForPortableArchive,
	TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
	TASK_CREATION_ORIGIN_SNAPSHOT_LABEL,
} from "../task-capsule/task-capsule-export-service";
import {
	readTaskCapsuleManifestPreview,
	verifyAndStageTaskCapsuleBlobsIntoClaimStore,
	verifyTaskCapsuleSource,
} from "../task-capsule/task-capsule-verification";
import {
	createDirectHttpBinaryStreamBlobTransport,
	createLegacyTrpcBase64BlobTransport,
	PeerMaterialBlobBinaryStreamUnsupportedError,
	PeerMaterialBlobTransientTransferError,
	type PeerMaterialBlobTransport,
} from "./peer-material-blob-transport";
import {
	adoptPeerTaskClaimMaterialBlobFromAnotherClaim,
	appendPeerTaskClaimMaterialChunk,
	finalizePeerTaskClaimMaterialBlob,
	findLocalClaimWithCompleteMaterialBlob,
	isPeerTaskClaimMaterialBlobComplete,
	listPeerTaskClaimRecords,
	mutatePeerTaskClaimRecord,
	peerTaskClaimMaterialBlobPath,
	peerTaskClaimMaterialDirectoryPath,
	readPeerTaskClaimMaterialBlob,
	readPeerTaskClaimMaterialPartialLength,
	readPeerTaskClaimRecord,
	readPeerTaskClaimSourceRelationNeighborhoodSnapshot,
	removePeerTaskClaimMaterial,
	writePeerTaskClaimSourceRelationNeighborhoodSnapshot,
} from "./peer-task-claim-record-store";
import { createPeerTaskClaimSourceAssertedRelationImporter } from "./peer-task-claim-source-asserted-relation-import";
import {
	matchDiscoveredRepositoriesAgainstSourceRepository,
	type PeerTaskClaimLocalRepositoryScanResult,
	resolvePeerTaskClaimLocalRepositoryDiscoveryRoots,
	scanLocalGitRepositoriesUnderDiscoveryRoots,
	selectUniqueOriginMatchedRepository,
} from "./peer-task-claim-target-repository-discovery";

// 来访实例 B 的认领作业：驱动所属实例 A 的迁出（request → 等冻结 → 下载材料 → 本机物化与回读 → commit → 激活）。
// 每一步先写记录再做下一步，全部幂等；runtime 每次启动都恢复未结束的认领。
//
// 安全性只靠两条：A 从受理起围栏住它那张卡；B 的卡在观察到 A 的 released 之前保持 awaiting_source_release（同样被围栏）。
// - 不可达、找不到、结果未知（I3）一律保持待接续，绝不当作中止；
// - commit 发出之前观察到撤权（401）：A 不可能已经迁出，本机材料只是读来的缓存，按「观察到撤权」整个清掉；
// - commit 发出之后观察到撤权：执行归属可能已经转过来，本机物化不删，保持待接续并说明原因。

const KANBAN_RUNTIME_SYSTEM_COMPONENT_NAME = "peer_task_claim_service";
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const MAXIMUM_BACKOFF_MS = 60_000;
const MATERIALIZATION_ATTEMPT_LIMIT = 5;
// 托管者还在心跳宽限期内（例如旧进程刚崩溃）时，过一段时间再来接管。
const CUSTODY_RETRY_DELAY_MS = 150_000;
// commit 被降档拒绝后，等来源的租约（10 分钟）过期再来对账。
const COMMIT_FORBIDDEN_RECONCILIATION_DELAY_MS = 11 * 60 * 1000;
const BLOB_READ_TIMEOUT_MS = 60_000;
const SIDE_STORE_IMPORT_ATTEMPT_LIMIT = 3;
const SIDE_STORE_IMPORT_RETRY_DELAY_MS = 1_000;
// 复制为独立新任务之后与来源对账的间隔：按退避从 1 分钟起、最长 5 分钟。来源的租约是 10 分钟（来源重启后从重启时刻
// 重新计时），最长间隔必须明显短于它：来源一恢复，本机在租约到期之前就能查到它，查询本身也为它续租。
const DEFAULT_COPY_RECONCILIATION_INITIAL_DELAY_MS = 60_000;
const DEFAULT_COPY_RECONCILIATION_MAXIMUM_DELAY_MS = 5 * 60_000;
// 来源连续几次找不到这次认领才停止对账；补发 commit 连续几次被来源报错才停止（停止后不再续租，来源的冻结随租约到期解除）。
const COPY_RECONCILIATION_NOT_FOUND_LIMIT = 3;
const COPY_RECONCILIATION_COMMIT_FAILURE_LIMIT = 5;
// 补发 commit 时持有本机这张卡的 closure 锁（挡住结案、再次迁出与删除），请求要有较短的时限。
const COPY_RECONCILIATION_REQUEST_TIMEOUT_MS = 20_000;

const PERMISSION_MODE_RANK: Record<RuntimeTaskAgentPermissionMode, number> = {
	ask_for_every_tool_use: 0,
	auto_approve_file_edits_only: 1,
	bypass_all_permission_prompts: 2,
};

// 跨机器可以原样带走的卡片字段（白名单）。路径、会话绑定、结案与交接记录、外部工作流、种子会话等本机专属字段不带。
const PORTABLE_TASK_CARD_FIELD_NAMES = [
	"title",
	"taskNameVersion",
	"taskDescription",
	"taskDescriptionLastUpdatedAt",
	"backlogTaskStartReadinessConditionsText",
	"prompt",
	"startInPlanMode",
	"taskAgentPermissionMode",
	"codexReasoningEffortOverride",
	"codexReasoningEffortFollowsNativeConfiguration",
	"codexConfigurationPermissionSelectionSource",
	"autoReviewEnabled",
	"autoReviewMode",
	"images",
	"taskCommentEntries",
	"taskStickerEntries",
	"taskStickerDeletedEntryIds",
	"agentId",
	"ompAgentSessionTransport",
	"taskConversationMode",
	"mostRecentlyLaunchedAgentSessionAgentId",
	"terminalAgentModelOverrideSettings",
	"baseRef",
] as const satisfies ReadonlyArray<keyof RuntimeBoardCard>;

export interface PeerTaskClaimServiceDependencies {
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => void | Promise<void>;
	warn: (message: string) => void;
	now?: () => number;
	pollIntervalMs?: number;
	heartbeatIntervalMs?: number;
	// 测试注入：缺省按已配对实例的地址与令牌建出站客户端。
	createPeerClient?: (
		endpoint: PeerKanbanInstanceIngressEndpoint,
		options: { workspaceId: string; requestTimeoutMs?: number },
	) => TRPCClient<RuntimeAppRouter>;
	// 可插拔材料 blob 传输注入（如外部云对象存储、跨境中继或测试桩）；缺省按来源能力选直连二进制流或旧版分块。
	createMaterialBlobTransport?: (input: {
		endpoint: PeerKanbanInstanceIngressEndpoint;
		workspaceId: string;
		client: TRPCClient<RuntimeAppRouter>;
		sourceSupportsBinaryMaterialStream: boolean;
		idleTimeoutMs: number;
	}) => PeerMaterialBlobTransport;
	// 导入的会话摘要写盘后装进本项目的会话管理器（缺省不装：测试或管理器尚未建出时，下次加载项目时从盘上读到）。
	hydrateImportedTaskSessionSummaries?: (
		workspaceId: string,
		workspacePath: string,
		sessions: Record<string, RuntimeTaskSessionSummary>,
	) => void | Promise<void>;
	// 测试注入：缺省落到本机 Claude / Codex 的原生存储。
	importNativeConversationArchive?: typeof importPeerTaskNativeConversationArchive;
	// 测试注入：缺省写进本机激活的关系账本（不阻塞，没有激活的 live 捕获时静默跳过）。
	recordTaskCreationOriginImport?: typeof recordTaskCreationOriginImportedAtPeerInstanceClaimWithoutBlocking;
	// 测试注入：缺省读本机持久实例身份。
	readLocalPersistentKanbanInstanceId?: () => Promise<string>;
	// findings 导入须经 exploratory-api 的第七个写点，由 runtime 注入；缺省时 findings 记一条没导入的提示。
	importExploratoryFindingsFromPeerInstanceClaim?: PeerInstanceClaimExploratoryFindingsImporter;
	// 测试注入：缺省导入全部附属存储。
	sideStoreTransfers?: PeerTaskSideStoreTransfer[];
	// 同时下载材料与物化工作树的认领条数上限（缺省 4）。
	maximumConcurrentMaterialTransfers?: number;
	// 测试注入：复制之后与来源对账的退避（缺省 1 分钟起、最长 5 分钟）。
	copyReconciliationInitialDelayMs?: number;
	copyReconciliationMaximumDelayMs?: number;
	// 在本机找来源仓库的副本（目标项目候选）：搜索根按这个 home 与平台推（测试注入隔离目录）。
	localRepositoryDiscoveryHomeDirectoryPath?: () => string;
	localRepositoryDiscoveryPlatform?: NodeJS.Platform;
	// M9：来源上已生效、两端都认领到本机的断言型关系经关系账本的认领导入写入方路径（M29）重建，由 runtime 注入；
	// 缺省不导入（来源关系只在快照里显示）。
	importSourceEffectiveReferenceRelationAtPeerTaskClaim?: PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort["importSourceEffectiveReferenceRelationAtPeerTaskClaim"];
	// 测试注入：导入暂时失败后的重试间隔（缺省 60 秒）。
	sourceAssertedRelationImportRetryDelayMs?: number;
	// 可注入 Harness 便携性适配器注册表（默认含 Claude L4 / Codex L3 / Retired Cline L0 / L1 回落）。
	harnessPortabilityRegistry?: HarnessPortabilityAdapterRegistry;
	// 导出 Task Capsule v1 时用于附带交接材料、关系邻域与创始来源快照（runtime 注入，缺省可选）。
	collectTaskMainSessionHandoverMaterial?: CollectTaskMainSessionHandoverMaterialForPeerTaskFallback;
	readSourceTaskRelationNeighborhood?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
	}) => Promise<GetRelationNeighborhoodSummaryResponse>;
	readSourceTaskCreationOrigin?: (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
	}) => Promise<TaskCreationOrigin | null>;
}

export class PeerTaskClaimRequestError extends Error {}

// 随认领登记目标项目：由路由器绑定本次请求的来源证据，调用「添加项目」（projects.add）的同一条实现，
// 授权规则也一样（界面手势或 CLI 的授权原话与路径预览指纹）。
export type PeerTaskClaimTargetProjectRegistrar = (
	request: RuntimeProjectAddRequest,
) => Promise<RuntimeProjectAddResponse>;

export interface PeerTaskClaimStartOptions {
	registerTargetProject?: PeerTaskClaimTargetProjectRegistrar;
}

const LOCAL_REPOSITORY_SCAN_CACHE_TTL_MS = 30_000;

export interface PeerTaskClaimStartInitiator {
	claimInitiator: PeerTaskClaimInitiator;
	ledgerActorEnvelope: PeerTaskClaimInitiatorLedgerActorEnvelope | null;
}

// 来源冻结时的卡片快照：哈希只证明没被改动，内容仍按不可信输入过 schema。
const peerTaskClaimCardSnapshotSchema = z.object({
	boardColumnId: runtimeBoardColumnIdSchema,
	card: runtimeBoardCardSchema,
});

class PeerTaskClaimMaterializationError extends Error {}
class PeerTaskClaimSourceAccessRevokedError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.());

function describePeerTaskClaimInitiatorForMessage(initiator: PeerTaskClaimInitiator): string {
	if (initiator.initiatorKind === "web_ui_user") return "本机用户（界面）";
	if (initiator.initiatorKind === "kanban_work_unit") return "本机的任务或会话（经 CLI）";
	return "本机未识别的客户端";
}

// 后台作业要接着做的记录：认领还没结束，或者复制之后还在与来源对账。
function peerTaskClaimRecordNeedsJob(record: PeerTaskClaimRecord): boolean {
	return !isPeerTaskClaimRecordSettled(record) || isPeerTaskClaimRecordAwaitingCopyReconciliation(record);
}

// 认领来的会话（主会话与侧会话）权限档位的上限：只收紧、不放宽。默认是本机默认档；本机用户授权「保留来源卡更宽的档位」时，
// 上限是来源卡自己的档位——授权的是界面与 CLI 展示给用户的那一档，侧会话里更宽的设置照样收紧到它。
export function resolveClaimedTaskAgentPermissionModeCeiling(
	record: Pick<PeerTaskClaimRecord, "keepSourceAgentPermissionMode">,
	targetDefault: RuntimeTaskAgentPermissionMode,
	sourceCardMode: RuntimeTaskAgentPermissionMode | undefined,
): RuntimeTaskAgentPermissionMode {
	if (!record.keepSourceAgentPermissionMode || !sourceCardMode) return targetDefault;
	return PERMISSION_MODE_RANK[sourceCardMode] > PERMISSION_MODE_RANK[targetDefault] ? sourceCardMode : targetDefault;
}

// 预检与批量受理时来源逐张检查 Git 工作状态：时限按卡数放宽（每张 1.5 秒，15 秒起、最多 5 分钟）。
function batchedSourceRequestTimeoutMs(taskCount: number): number {
	return Math.min(15_000 + taskCount * 1_500, 300_000);
}

// 仓库的某个 remote 与给定地址同源（按匹配口径规范化后相同）。
async function repositoryHasRemoteMatchingUrl(repositoryPath: string, url: string): Promise<boolean> {
	const listed = await runGit(repositoryPath, ["config", "--get-regexp", "^remote\\..*\\.url$"]);
	if (!listed.ok) return false;
	const wanted = normalizeGitRemoteUrlForRepositoryMatching(url);
	return listed.stdout
		.split("\n")
		.map((line) => line.slice(line.indexOf(" ") + 1).trim())
		.some((remoteUrl) => remoteUrl && normalizeGitRemoteUrlForRepositoryMatching(remoteUrl) === wanted);
}

// 来源按「接收方没有任何提交」估算的体量超限（细分码 estimated_transfer_size_exceeds_limit）：本机还没有目标仓库时
// 只可能是克隆，克隆之后按本机已有的提交重新预检，增量通常远小于完整历史，这时不能据此挡住。改成提示；按改动文件
// 原始大小判的超限（transfer_size_exceeds_limit）与历史无关，照旧挡住。
export function downgradeEstimatedTransferSizeBlockersWithoutTargetRepository(
	source: Pick<PeerTaskReleasePreviewResponse, "tasks">,
): void {
	for (const task of source.tasks) {
		const estimated = task.blockers.filter(
			(blocker) =>
				blocker.code === "git_working_state_not_transferable" &&
				blocker.detailCode === "estimated_transfer_size_exceeds_limit",
		);
		if (!estimated.length) continue;
		task.blockers = task.blockers.filter((blocker) => !estimated.includes(blocker));
		for (const blocker of estimated)
			task.notices.push({
				code: "estimated_transfer_size_exceeds_limit_without_target_repository",
				message: `${blocker.message}这是按本机没有任何历史估算的；克隆之后会按本机已有的提交重新估算，超限才挡住。`,
			});
	}
}

export function createPeerTaskClaimService(deps: PeerTaskClaimServiceDependencies) {
	const now = deps.now ?? Date.now;
	const harnessRegistry = deps.harnessPortabilityRegistry ?? getDefaultHarnessPortabilityAdapterRegistry();
	const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
	const thisRuntimeProcessInstanceId = getThisRuntimeProcessInstanceId();
	const jobsByClaimId = new Map<string, Promise<void>>();
	const mutexByClaimId = new Map<string, Promise<unknown>>();
	const materializationAttemptsByClaimId = new Map<string, number>();
	// 「观察到撤权」的清理代次：撤权前发出、之后才返回的材料读取按代次丢弃，不写回盘上。
	const revocationGenerationByPeerInstanceId = new Map<string, number>();
	// 每条作业开始时看到的撤权代次：进入 commit_sent 之前与当前代次比较，作业期间任何地方观察到的撤权都算数。
	const revocationGenerationAtJobStartByClaimId = new Map<string, number>();
	const resumeTimersByClaimId = new Map<string, { timer: NodeJS.Timeout; dueAtEpochMs: number }>();
	const copyReconciliationInitialDelayMs =
		deps.copyReconciliationInitialDelayMs ?? DEFAULT_COPY_RECONCILIATION_INITIAL_DELAY_MS;
	const copyReconciliationMaximumDelayMs =
		deps.copyReconciliationMaximumDelayMs ?? DEFAULT_COPY_RECONCILIATION_MAXIMUM_DELAY_MS;
	// 复制之后对账的当前退避与补发 commit 的连续失败次数（只在内存：runtime 重启后从头计）。
	const copyReconciliationDelayByClaimId = new Map<string, number>();
	const copyReconciliationCommitFailuresByClaimId = new Map<string, number>();
	let closed = false;
	let stopListeningForRevocations: (() => void) | null = null;
	// 作业循环里的退避与轮询睡眠：关闭时立即叫醒，不让 runtime 退出等一整个退避周期。
	const wakeSleepingJobs = new Set<() => void>();
	const sleepUnlessClosed = (ms: number) =>
		new Promise<void>((resolveSleep) => {
			if (closed) {
				resolveSleep();
				return;
			}
			const wake = () => {
				clearTimeout(timer);
				wakeSleepingJobs.delete(wake);
				resolveSleep();
			};
			const timer = setTimeout(wake, ms);
			timer.unref?.();
			wakeSleepingJobs.add(wake);
		});

	const intentFor = (kind: string) =>
		buildTaskMutationIntentForKanbanRuntimeSystemComponent(kind, KANBAN_RUNTIME_SYSTEM_COMPONENT_NAME);

	const withClaimMutex = async <T>(claimId: string, action: () => Promise<T>): Promise<T> => {
		const previous = mutexByClaimId.get(claimId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(action);
		mutexByClaimId.set(claimId, next);
		try {
			return await next;
		} finally {
			if (mutexByClaimId.get(claimId) === next) mutexByClaimId.delete(claimId);
		}
	};

	const update = async (claimId: string, patch: (record: PeerTaskClaimRecord) => Partial<PeerTaskClaimRecord>) =>
		await mutatePeerTaskClaimRecord(claimId, (current) => {
			if (!current) return { next: null, result: null };
			const next = { ...current, ...patch(current), updatedAtEpochMs: now() };
			return { next, result: next };
		});

	const sourceAssertedRelationImporter = createPeerTaskClaimSourceAssertedRelationImporter({
		importRelation: deps.importSourceEffectiveReferenceRelationAtPeerTaskClaim,
		listClaimRecords: listPeerTaskClaimRecords,
		// 内容读不懂（截断、旧版本写的形状）当作没有快照；其余 I/O 失败抛出，由导入器稍后重试。
		readSourceRelationNeighborhoodSnapshot: async (claimId) => {
			try {
				return await readPeerTaskClaimSourceRelationNeighborhoodSnapshot(claimId);
			} catch (error) {
				if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
					deps.warn(`[peer-task-claim] 来源关系快照读不懂，按没有快照处理 claim=${claimId} ${error.message}`);
					return null;
				}
				throw error;
			}
		},
		listLocalWorkspaceIds: async () =>
			(await listWorkspaceIndexEntries({ requireCompleteRead: true })).map((entry) => entry.workspaceId),
		loadBoardCards: async (workspaceId) =>
			(await loadWorkspaceBoardById(workspaceId)).columns.flatMap((column) => column.cards),
		markClaimRecordSettled: async (claimId, notImportedRelationDescriptions) => {
			await update(claimId, (latest) => ({
				sourceAssertedRelationImportSettledAtEpochMs: now(),
				...(notImportedRelationDescriptions.length > 0
					? {
							notices: [
								...latest.notices,
								{
									code: "source_asserted_relations_not_imported",
									message: `来源实例上的 ${notImportedRelationDescriptions.length} 条关系没能在本机重建：${notImportedRelationDescriptions.join("；")}`,
								},
							],
						}
					: {}),
			}));
		},
		warn: deps.warn,
		retryDelayAfterTransientFailureMs: deps.sourceAssertedRelationImportRetryDelayMs,
	});

	const broadcastTarget = (record: PeerTaskClaimRecord) => {
		void Promise.resolve(
			deps.broadcastRuntimeWorkspaceStateUpdated(record.target.workspaceId, record.target.workspacePath),
		).catch(() => undefined);
	};

	const endpointFor = async (peerInstanceId: string): Promise<PeerKanbanInstanceIngressEndpoint> => {
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(peerInstanceId);
		if (!peer) throw new PeerTaskClaimSourceAccessRevokedError("来源实例已不在本机的配对列表里。");
		return buildOutboundEndpointFromPairedPeerRecord(peer);
	};

	const clientFor = async (
		peerInstanceId: string,
		sourceWorkspaceId: string,
		requestTimeoutMs?: number,
	): Promise<TRPCClient<RuntimeAppRouter>> => {
		const endpoint = await endpointFor(peerInstanceId);
		const options = { workspaceId: sourceWorkspaceId, ...(requestTimeoutMs ? { requestTimeoutMs } : {}) };
		return deps.createPeerClient
			? deps.createPeerClient(endpoint, options)
			: createPeerKanbanInstanceIngressTrpcClient(endpoint, options);
	};

	const sourceClientOf = async (record: PeerTaskClaimRecord, requestTimeoutMs?: number) =>
		await clientFor(
			record.sourcePeerInstance.persistentKanbanInstanceId,
			record.sourceTask.workspaceId,
			requestTimeoutMs,
		);

	const extractMainSessionDivergenceForCard = (record: PeerTaskClaimRecord) => {
		const mainDivergence = record.sessionImport?.nativeConversationDivergences?.find((item) => item.isMainSession);
		return mainDivergence
			? {
					agentId: mainDivergence.agentId,
					nativeSessionId: mainDivergence.nativeSessionId,
					summaryMessage: mainDivergence.summaryMessage,
				}
			: undefined;
	};

	const transferOf = (
		record: PeerTaskClaimRecord,
		phase: "awaiting_source_release" | "active",
	): RuntimeTaskPeerInstanceOwnershipTransfer => {
		const mainSessionNativeConversationDivergence = extractMainSessionDivergenceForCard(record);
		return {
			role: "claimed_from_peer_instance",
			claimId: record.claimId,
			sourcePeerInstance: record.sourcePeerInstance,
			sourceTask: record.sourceTask,
			phase,
			claimInitiator: record.claimInitiator,
			lastChangedAtEpochMs: now(),
			...(mainSessionNativeConversationDivergence
				? { mainSessionNativeConversationDivergence }
				: record.sessionImport
					? { mainSessionContinuation: record.sessionImport.mainSessionContinuation }
					: {}),
		};
	};

	const copiedTransferOf = (
		record: PeerTaskClaimRecord,
		sourceReconciliation: TaskCopiedFromPeerInstanceSourceReconciliation | null,
	): RuntimeTaskPeerInstanceOwnershipTransfer => {
		const mainSessionNativeConversationDivergence = extractMainSessionDivergenceForCard(record);
		return {
			role: "copied_from_peer_instance_without_release_evidence",
			claimId: record.claimId,
			sourcePeerInstance: record.sourcePeerInstance,
			sourceTask: record.sourceTask,
			claimInitiator: record.claimInitiator,
			copiedAtEpochMs: record.copyAsIndependentTaskRequest?.requestedAtEpochMs ?? now(),
			lastChangedAtEpochMs: now(),
			...(mainSessionNativeConversationDivergence
				? { mainSessionNativeConversationDivergence }
				: record.sessionImport
					? { mainSessionContinuation: record.sessionImport.mainSessionContinuation }
					: {}),
			...(sourceReconciliation ? { sourceReconciliation } : {}),
		};
	};

	// ── 本机物化的清理（丢弃）────────────────────────────────────────────────────────

	// 来源卡的创始来源：直连来源读一次并换算到本机命名空间（只换算这一次；经本机转发层读到的应答已换算过，不能用）。
	// 任何失败都只记原因：创始来源是元数据，不拦认领（10d58）。读取期间观察到撤权的，应答丢弃（返回 null，不写回）。
	const readSourceTaskCreationOrigin = async (
		record: PeerTaskClaimRecord,
	): Promise<PeerTaskClaimSourceTaskCreationOrigin | null> => {
		const readAtEpochMs = now();
		const previous = record.sourceTaskCreationOrigin;
		const readAttemptCount = (previous?.readState === "unavailable" ? previous.readAttemptCount : 0) + 1;
		const unavailable = (unavailableReason: string, retryable: boolean): PeerTaskClaimSourceTaskCreationOrigin => ({
			readState: "unavailable",
			readAtEpochMs,
			unavailableReason,
			retryable,
			readAttemptCount,
		});
		const peerId = record.sourcePeerInstance.persistentKanbanInstanceId;
		const generation = revocationGenerationByPeerInstanceId.get(peerId) ?? 0;
		let origin: TaskCreationOrigin;
		try {
			const client = await sourceClientOf(record, 20_000);
			const response = await client.workUnit.getTaskCreationOrigin.query({
				taskId: record.sourceTask.taskId,
				taskIncarnationCreatedAtEpochMs: record.sourceTask.taskIncarnationCreatedAtEpochMs,
			});
			if ((revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !== generation) return null;
			// 应答按本机的 schema 校验（客户端不校验输出）：较新的来源可能带本机不认识的取值。
			const parsed = taskCreationOriginSchema.safeParse(response.taskCreationOrigin);
			if (!parsed.success) return unavailable("来源的创始来源格式本机不认识（两端版本可能不同）。", false);
			origin = parsed.data;
		} catch (error) {
			if ((revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !== generation) return null;
			return unavailable(`读取来源的创始来源失败：${error instanceof Error ? error.message : String(error)}`, true);
		}
		if (origin.recordState === "unavailable")
			return unavailable(origin.unavailableReason ?? "来源暂时读不到这张卡的创始来源。", true);
		try {
			const localPersistentKanbanInstanceId = deps.readLocalPersistentKanbanInstanceId
				? await deps.readLocalPersistentKanbanInstanceId()
				: (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
			const snapshot = taskCreationOriginSchema.parse(
				buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead(origin, {
					sourcePersistentKanbanInstanceId: peerId,
					localPersistentKanbanInstanceId,
				}),
			);
			return { readState: "read", readAtEpochMs, importedTaskCreationOriginSnapshot: snapshot };
		} catch (error) {
			return unavailable(`换算来源的创始来源失败：${error instanceof Error ? error.message : String(error)}`, false);
		}
	};

	// 激活（或复制）之后：此前没读到、或读取失败可重试（有上限）的，再读一次，然后写导入事件。
	const MAXIMUM_CREATION_ORIGIN_READ_ATTEMPTS = 5;
	const settleCreationOriginImport = async (record: PeerTaskClaimRecord) => {
		let current = record;
		const origin = current.sourceTaskCreationOrigin;
		const shouldRead =
			current.creationOriginImportEventRecordedAtEpochMs === null &&
			(origin === null ||
				(origin.readState === "unavailable" &&
					origin.retryable &&
					origin.readAttemptCount < MAXIMUM_CREATION_ORIGIN_READ_ATTEMPTS));
		if (shouldRead) {
			const reread = await readSourceTaskCreationOrigin(current);
			if (reread) current = (await update(current.claimId, () => ({ sourceTaskCreationOrigin: reread }))) ?? current;
		}
		await recordCreationOriginImport(current);
	};

	// 激活或复制为独立新任务之后写创始来源导入事件（后台、不阻塞）；写进账本后在记录上打标记，
	// 没打上的由 runtime 启动恢复再写一次（幂等键去重）。来源读不到创始来源时不写：投影显示「未记录」。
	const recordCreationOriginImport = async (record: PeerTaskClaimRecord) => {
		const origin = record.sourceTaskCreationOrigin;
		if (
			origin?.readState !== "read" ||
			record.creationOriginImportEventRecordedAtEpochMs !== null ||
			record.targetTaskIncarnationCreatedAtEpochMs === null
		)
			return;
		// 只给本机看板上确实是这次认领落下的那一代卡写（激活时找不到卡的记录不写）。
		const board = await loadWorkspaceBoardById(record.target.workspaceId).catch(() => null);
		const card = board?.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === record.reservedTargetTaskId);
		if (card?.createdAt !== record.targetTaskIncarnationCreatedAtEpochMs) return;
		(deps.recordTaskCreationOriginImport ?? recordTaskCreationOriginImportedAtPeerInstanceClaimWithoutBlocking)(
			{
				claimId: record.claimId,
				subjectKanbanBoardCard: {
					workUnitType: "kanban_board_card",
					workspaceId: record.target.workspaceId,
					taskId: record.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
				},
				sourcePersistentKanbanInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				sourceKanbanInstanceDisplayName: record.sourcePeerInstance.displayName,
				sourceWorkspaceId: record.sourceTask.workspaceId,
				sourceTaskId: record.sourceTask.taskId,
				sourceTaskIncarnationCreatedAtEpochMs: record.sourceTask.taskIncarnationCreatedAtEpochMs,
				importedTaskCreationOriginSnapshot: origin.importedTaskCreationOriginSnapshot,
				claimInitiatorLedgerActorEnvelope: record.claimInitiatorLedgerActorEnvelope,
			},
			async () => {
				await update(record.claimId, () => ({ creationOriginImportEventRecordedAtEpochMs: now() }));
			},
		);
	};

	const removeLocalMaterialization = async (record: PeerTaskClaimRecord) => {
		const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(record.target.workspaceId);
		const workspacePath = scope?.repoPath ?? record.target.workspacePath;
		const registry = await ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard(
			record.target.workspaceId,
			() => loadWorkspaceBoardById(record.target.workspaceId),
		);
		const discardMutation = await mutateWorkspaceState(
			workspacePath,
			intentFor("peer_instance_task_claim_discarded"),
			(state) => {
				let removed = false;
				const columns = state.board.columns.map((column) => {
					const cards = column.cards.filter((card) => {
						const isOurs =
							card.id === record.reservedTargetTaskId &&
							card.taskPeerInstanceOwnershipTransfer?.role === "claimed_from_peer_instance" &&
							card.taskPeerInstanceOwnershipTransfer.claimId === record.claimId &&
							card.taskPeerInstanceOwnershipTransfer.phase === "awaiting_source_release";
						if (isOurs) removed = true;
						return !isOurs;
					});
					return cards.length === column.cards.length ? column : { ...column, cards };
				});
				const cardStillExists = columns.some((column) =>
					column.cards.some((card) => card.id === record.reservedTargetTaskId),
				);
				// 当半成品卡已被本次回滚移除（或离线冷导入中途崩溃尚未落卡）时，同步清理已写入的孤立会话摘要。
				let sessionsChanged = false;
				const nextSessions = { ...state.sessions };
				if (removed || (!cardStillExists && record.offlineCapsuleReconciliationContext !== null)) {
					const sessionIdsToRemove = new Set<string>([record.reservedTargetTaskId]);
					for (const targetSessionId of Object.values(
						record.sessionImport?.targetSessionIdBySourceSessionId ?? {},
					)) {
						sessionIdsToRemove.add(targetSessionId);
					}
					for (const [sessionId, summary] of Object.entries(nextSessions)) {
						if (
							sessionIdsToRemove.has(sessionId) ||
							summary.taskConversationSessionMetadata?.workspaceTaskId === record.reservedTargetTaskId
						) {
							delete nextSessions[sessionId];
							sessionsChanged = true;
						}
					}
				}
				const changed = removed || sessionsChanged;
				return {
					board: removed ? { ...state.board, columns } : state.board,
					...(sessionsChanged ? { sessions: nextSessions } : {}),
					value: { removed, cardStillExists },
					save: changed,
				};
			},
		);
		if (discardMutation.value.removed) {
			registry.setTaskPeerInstanceOwnershipTransfer(record.reservedTargetTaskId, undefined);
		}
		if (
			discardMutation.value.removed ||
			(!discardMutation.value.cardStillExists && record.offlineCapsuleReconciliationContext !== null)
		) {
			await removeTaskScratchDirectory({
				workspaceId: record.target.workspaceId,
				taskId: record.reservedTargetTaskId,
			}).catch(() => undefined);
		}
		await removeWorktreeMaterializedByThisClaim(record, workspacePath);
		if (record.createdLocalBranchName && record.manifest?.git) {
			// 只删本次认领新建、仍指向来源 HEAD、也没有被别的工作树检出的分支。
			const branchRef = `refs/heads/${record.createdLocalBranchName}`;
			const tip = await runGit(workspacePath, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`]);
			const checkedOut = await runGit(workspacePath, ["worktree", "list", "--porcelain"]);
			if (
				tip.ok &&
				tip.stdout === record.manifest.git.headCommit &&
				!(checkedOut.ok && checkedOut.stdout.split("\n").includes(`branch ${branchRef}`))
			)
				await runGit(workspacePath, ["update-ref", "-d", branchRef, record.manifest.git.headCommit]);
		}
		const listed = await runGit(workspacePath, [
			"for-each-ref",
			"--format=%(refname)",
			`refs/kanban/task-peer-claims/${record.claimId}/`,
		]);
		for (const refName of listed.ok ? listed.stdout.split("\n").filter(Boolean) : [])
			await runGit(workspacePath, ["update-ref", "-d", refName]);
		await removePeerTaskClaimMaterial(record.claimId);
		broadcastTarget(record);
	};

	// 工作树只在确认是本次认领物化出来的时候才删：本机卡就是本次认领的那张，或者（卡已不在、物化中断时）工作树的 HEAD
	// 正是来源 HEAD。不认识的工作树保留不动、如实报错。删除失败也报错，让作业重试，不把记录写成已丢弃。
	const removeWorktreeMaterializedByThisClaim = async (record: PeerTaskClaimRecord, workspacePath: string) => {
		const board = await loadWorkspaceBoardById(record.target.workspaceId);
		const cardWithReservedId = board.columns
			.flatMap((column) => column.cards)
			.find((card) => card.id === record.reservedTargetTaskId);
		if (cardWithReservedId) return;
		const pathInfo = await getTaskWorkspacePathInfo({
			cwd: workspacePath,
			taskId: record.reservedTargetTaskId,
			baseRef: record.manifest?.git?.headCommit ?? "HEAD",
			worktreeMode: "branch",
		});
		if (!pathInfo.exists) return;
		const head = await runGit(pathInfo.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		// 只迁卡片的认领从不物化工作树：预留任务号下的工作树一定不是它建的。
		if (!record.manifest?.git || !head.ok || head.stdout !== record.manifest.git.headCommit) {
			deps.warn(
				`[peer-task-claim] 预留任务号 ${record.reservedTargetTaskId} 下有一份不属于本次认领的工作树，保留不动 claim=${record.claimId}`,
			);
			return;
		}
		const deleted = await deleteTaskWorktree({
			repoPath: workspacePath,
			taskId: record.reservedTargetTaskId,
			worktreeMode: "branch",
			skipTaskPatchCaptureBeforeRemoval: true,
		});
		if (!deleted.ok) throw new Error(`清理本次认领物化的工作树失败：${deleted.error ?? "未知原因"}`);
	};

	const settleAsDiscarded = async (
		record: PeerTaskClaimRecord,
		code: NonNullable<PeerTaskClaimRecord["outcome"]>["code"],
		message: string,
	) => {
		await removeLocalMaterialization(record);
		// 撤权之后丢弃的，连记录里从来源读来的内容（清单、标题、阻塞项、提示）也一并清掉：凡是从该实例读来的缓存都要删。
		const scrubSourceContent = code === "source_access_revoked_before_commit";
		await update(record.claimId, () => ({
			phase: "discarded",
			outcome: { code, message },
			lastError: null,
			custodianRuntimeProcessInstanceId: null,
			...(scrubSourceContent
				? {
						manifest: null,
						sourceTaskTitle: null,
						rejectionBlockers: [],
						notices: [],
						sourceWaitingFor: null,
						sourceTaskCreationOrigin: null,
					}
				: {}),
		}));
	};

	// ── 各阶段 ──────────────────────────────────────────────────────────────────────

	// ── 同一来源项目的认领合并查询 ─────────────────────────────────────────────────────
	// 批量认领时 N 条作业各自每 2 秒查一次、每 60 秒心跳一次会是 N 倍的请求：同一来源实例、同一来源项目的进行中认领共用
	// 一次 getStatus（最多 200 条，查询本身为它们全部续租），结果在一个轮询间隔内复用；并发的调用等同一次请求。
	// 撤权代次随结果记下：撤权之后不再用撤权前读到的结果，撤权前发出、之后才返回的读取也不写回（凡是从该实例读来的缓存都要删）。
	type BatchedSourceReleaseStatuses = {
		fetchedAtEpochMs: number;
		revocationGeneration: number;
		statusByClaimId: Map<string, PeerTaskReleaseStatus>;
	};
	const batchedSourceReleaseStatusesByKey = new Map<string, BatchedSourceReleaseStatuses>();
	const inFlightBatchedSourceReleaseStatusReadsByKey = new Map<string, Promise<BatchedSourceReleaseStatuses>>();

	const readSourceReleaseStatusBatched = async (
		record: PeerTaskClaimRecord,
		options: { fresh?: boolean } = {},
	): Promise<PeerTaskReleaseStatus | undefined> => {
		const peerId = record.sourcePeerInstance.persistentKanbanInstanceId;
		const key = `${peerId}\u0000${record.sourceTask.workspaceId}`;
		const generationNow = revocationGenerationByPeerInstanceId.get(peerId) ?? 0;
		const cached = batchedSourceReleaseStatusesByKey.get(key);
		if (
			!options.fresh &&
			cached &&
			cached.revocationGeneration === generationNow &&
			Date.now() - cached.fetchedAtEpochMs < pollIntervalMs &&
			cached.statusByClaimId.has(record.claimId)
		)
			return cached.statusByClaimId.get(record.claimId);
		const inFlight = inFlightBatchedSourceReleaseStatusReadsByKey.get(key);
		if (inFlight && !options.fresh) {
			const shared = await inFlight;
			if (shared.statusByClaimId.has(record.claimId)) return shared.statusByClaimId.get(record.claimId);
		}
		const read = (async () => {
			const generationAtSend = revocationGenerationByPeerInstanceId.get(peerId) ?? 0;
			// 只带本进程里作业还在跑的认领：作业被刻意停下（例如 commit 被降档后等来源的租约到期）的，不能被兄弟的
			// 查询顺带续租。
			const siblings = (await listPeerTaskClaimRecords()).filter(
				(candidate) =>
					candidate.claimId !== record.claimId &&
					!isPeerTaskClaimRecordSettled(candidate) &&
					candidate.phase !== "preparing" &&
					candidate.custodianRuntimeProcessInstanceId === thisRuntimeProcessInstanceId &&
					candidate.sourcePeerInstance.persistentKanbanInstanceId ===
						record.sourcePeerInstance.persistentKanbanInstanceId &&
					candidate.sourceTask.workspaceId === record.sourceTask.workspaceId,
			);
			const claimIds = [record.claimId, ...siblings.map((candidate) => candidate.claimId)].slice(
				0,
				MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE,
			);
			const client = await sourceClientOf(record);
			const response = await client.taskPeerRelease.getStatus.query({ claimIds });
			if ((revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !== generationAtSend) {
				batchedSourceReleaseStatusesByKey.delete(key);
				throw new PeerTaskClaimSourceAccessRevokedError("查询期间观察到来源撤销了访问授权。");
			}
			const statuses: BatchedSourceReleaseStatuses = {
				fetchedAtEpochMs: Date.now(),
				revocationGeneration: generationAtSend,
				statusByClaimId: new Map(response.releases.map((status) => [status.claimId, status])),
			};
			batchedSourceReleaseStatusesByKey.set(key, statuses);
			return statuses;
		})();
		inFlightBatchedSourceReleaseStatusReadsByKey.set(key, read);
		try {
			return (await read).statusByClaimId.get(record.claimId);
		} finally {
			if (inFlightBatchedSourceReleaseStatusReadsByKey.get(key) === read)
				inFlightBatchedSourceReleaseStatusReadsByKey.delete(key);
		}
	};

	// 同一批兄弟认领正在下载或已经下完同一份材料（共享 bundle）：等它、然后本机链接过来，同一份只从来源下载一次。
	// 「有没有人在下、没有就登记成自己在下」在第一次 await 之前同步完成，并发的兄弟不会各下一份。
	const sharedMaterialDownloadsByBatchAndSha = new Map<string, Promise<void>>();

	const adoptCompleteMaterialBlobFromBatchSibling = async (
		record: PeerTaskClaimRecord,
		siblingClaimIds: readonly string[],
		sha256: string,
	): Promise<boolean> => {
		for (const siblingClaimId of siblingClaimIds) {
			if (!(await isPeerTaskClaimMaterialBlobComplete(siblingClaimId, sha256))) continue;
			try {
				await adoptPeerTaskClaimMaterialBlobFromAnotherClaim(siblingClaimId, record.claimId, sha256);
				return true;
			} catch {
				// 兄弟的那份读不了（例如正好被清理）：换下一个，或自己下载。
			}
		}
		return false;
	};

	const SMALL_BLOB_CONCURRENCY_LIMIT = 3;
	const SMALL_BLOB_MAXIMUM_BYTES = 8 * 1024 * 1024;

	const downloadMaterial = async (record: PeerTaskClaimRecord) => {
		const manifest = record.manifest;
		if (!manifest) throw new Error("还没有材料清单。");
		const peerId = record.sourcePeerInstance.persistentKanbanInstanceId;
		const generation = revocationGenerationByPeerInstanceId.get(peerId) ?? 0;
		const endpoint = await endpointFor(peerId);
		const client = deps.createPeerClient
			? deps.createPeerClient(endpoint, {
					workspaceId: record.sourceTask.workspaceId,
					requestTimeoutMs: BLOB_READ_TIMEOUT_MS,
				})
			: createPeerKanbanInstanceIngressTrpcClient(endpoint, {
					workspaceId: record.sourceTask.workspaceId,
					requestTimeoutMs: BLOB_READ_TIMEOUT_MS,
				});
		const legacyTransport = createLegacyTrpcBase64BlobTransport({
			client,
			chunkBytes: MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES,
		});
		let activeTransport: PeerMaterialBlobTransport = deps.createMaterialBlobTransport
			? deps.createMaterialBlobTransport({
					endpoint,
					workspaceId: record.sourceTask.workspaceId,
					client,
					sourceSupportsBinaryMaterialStream: record.sourceSupportsBinaryMaterialStream,
					idleTimeoutMs: BLOB_READ_TIMEOUT_MS,
				})
			: record.sourceSupportsBinaryMaterialStream && !deps.createPeerClient
				? createDirectHttpBinaryStreamBlobTransport({
						endpoint,
						workspaceId: record.sourceTask.workspaceId,
						idleTimeoutMs: BLOB_READ_TIMEOUT_MS,
					})
				: legacyTransport;
		// 同批兄弟的列表只读一次（每个 blob 都扫全部认领记录，批大时是平方级的读）。
		const siblingClaimIds = record.batchId
			? (await listPeerTaskClaimRecords())
					.filter((candidate) => candidate.batchId === record.batchId && candidate.claimId !== record.claimId)
					.map((candidate) => candidate.claimId)
			: [];
		// 同一清单中按 sha256 去重：避免重复下载相同内容。
		const uniqueBlobs: typeof manifest.blobs = [];
		const seenSha256s = new Set<string>();
		for (const blob of manifest.blobs) {
			if (seenSha256s.has(blob.sha256)) continue;
			seenSha256s.add(blob.sha256);
			uniqueBlobs.push(blob);
		}
		const downloadSingleBlob = async (blob: (typeof manifest.blobs)[number], signal?: AbortSignal): Promise<void> => {
			if (signal?.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
			}
			const sharedKey = record.batchId ? `${record.batchId}\u0000${blob.sha256}` : null;
			let releaseSharedDownload: (() => void) | null = null;
			for (;;) {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
				}
				if (await isPeerTaskClaimMaterialBlobComplete(record.claimId, blob.sha256)) break;
				if (await adoptCompleteMaterialBlobFromBatchSibling(record, siblingClaimIds, blob.sha256)) break;
				// 跨批整文件 sha256 零索引复用：本机活跃材料池里已有校验通过的同 sha256 文件时直接硬链接/CoW 复用。
				const localReusableClaimId = await findLocalClaimWithCompleteMaterialBlob(blob.sha256, record.claimId);
				if (localReusableClaimId) {
					try {
						await adoptPeerTaskClaimMaterialBlobFromAnotherClaim(
							localReusableClaimId,
							record.claimId,
							blob.sha256,
						);
						break;
					} catch {
						// 原材料并发清理时回退正常下载。
					}
				}
				const inFlight = sharedKey ? sharedMaterialDownloadsByBatchAndSha.get(sharedKey) : undefined;
				if (inFlight) {
					await inFlight.catch(() => undefined);
					continue;
				}
				if (sharedKey) {
					let settle: () => void = () => undefined;
					sharedMaterialDownloadsByBatchAndSha.set(
						sharedKey,
						new Promise<void>((resolveDownload) => {
							settle = resolveDownload;
						}),
					);
					releaseSharedDownload = () => {
						sharedMaterialDownloadsByBatchAndSha.delete(sharedKey);
						settle();
					};
				}
				break;
			}
			if (await isPeerTaskClaimMaterialBlobComplete(record.claimId, blob.sha256)) {
				releaseSharedDownload?.();
				return;
			}
			try {
				const runDownloadWithTransport = async (transport: PeerMaterialBlobTransport) => {
					if (signal?.aborted) {
						throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
					}
					const offset = await readPeerTaskClaimMaterialPartialLength(record.claimId, blob.sha256);
					if (offset < blob.byteLength) {
						await transport.downloadBlobRangeToWriter(
							{
								claimId: record.claimId,
								blobSha256: blob.sha256,
								expectedByteLength: blob.byteLength,
								resumeFromByteOffset: offset,
								signal,
							},
							async (chunk) => {
								if (signal?.aborted) {
									throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
								}
								if ((revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !== generation) {
									throw new PeerTaskClaimSourceAccessRevokedError("下载期间观察到来源撤销了访问授权。");
								}
								await appendPeerTaskClaimMaterialChunk(record.claimId, blob.sha256, chunk);
							},
						);
					}
					if (signal?.aborted) {
						throw signal.reason instanceof Error ? signal.reason : new Error("材料下载已取消。");
					}
					if ((revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !== generation) {
						throw new PeerTaskClaimSourceAccessRevokedError("下载期间观察到来源撤销了访问授权。");
					}
					if (blob.byteLength === 0 && offset === 0) {
						await appendPeerTaskClaimMaterialChunk(record.claimId, blob.sha256, Buffer.alloc(0));
					}
					await finalizePeerTaskClaimMaterialBlob(record.claimId, blob.sha256);
				};
				const attemptedTransport = activeTransport;
				try {
					await runDownloadWithTransport(attemptedTransport);
				} catch (error) {
					if (
						!signal?.aborted &&
						error instanceof PeerMaterialBlobBinaryStreamUnsupportedError &&
						attemptedTransport.transportKind === "direct_http_binary_stream"
					) {
						activeTransport = legacyTransport;
						await runDownloadWithTransport(legacyTransport);
					} else {
						throw error;
					}
				}
			} finally {
				releaseSharedDownload?.();
			}
		};
		const smallBlobs = uniqueBlobs.filter((blob) => blob.byteLength <= SMALL_BLOB_MAXIMUM_BYTES);
		const largeBlobs = uniqueBlobs.filter((blob) => blob.byteLength > SMALL_BLOB_MAXIMUM_BYTES);
		if (smallBlobs.length > 0) {
			let nextIndex = 0;
			let firstError: unknown;
			let hasError = false;
			const batchAbortController = new AbortController();
			const workerCount = Math.min(SMALL_BLOB_CONCURRENCY_LIMIT, smallBlobs.length);
			// 用统一 AbortController + allSettled 保证首个 worker 失败后立刻取消其余 worker 并等待全部退出，
			// 避免旧 worker 在外层重试或清理材料目录时继续往同一 `.partial` 文件追加字节。
			await Promise.allSettled(
				Array.from({ length: workerCount }, async () => {
					try {
						while (!batchAbortController.signal.aborted && nextIndex < smallBlobs.length) {
							const current = smallBlobs[nextIndex];
							nextIndex += 1;
							if (current) await downloadSingleBlob(current, batchAbortController.signal);
						}
					} catch (workerError) {
						if (!hasError) {
							hasError = true;
							firstError = workerError;
							batchAbortController.abort(workerError);
						}
					}
				}),
			);
			if (hasError) throw firstError;
		}
		for (const blob of largeBlobs) {
			await downloadSingleBlob(blob);
		}
		return uniqueBlobs.map((blob) => blob.sha256);
	};

	const buildTargetCard = async (
		record: PeerTaskClaimRecord,
		snapshot: { boardColumnId: RuntimeBoardColumnId; card: RuntimeBoardCard },
		createdAt: number,
	): Promise<RuntimeBoardCard> => {
		const source = snapshot.card;
		const portable: Partial<RuntimeBoardCard> = {};
		for (const fieldName of PORTABLE_TASK_CARD_FIELD_NAMES)
			if (source[fieldName] !== undefined) Object.assign(portable, { [fieldName]: source[fieldName] });
		// 权限档位只收紧、不放宽：比本机默认档宽时收紧到默认档，除非本机用户明确授权保留。
		const targetDefault = resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
			(await loadRuntimeConfig(record.target.workspacePath)).agentAutonomousModeEnabled,
		);
		const sourceMode = source.taskAgentPermissionMode;
		if (
			sourceMode &&
			PERMISSION_MODE_RANK[sourceMode] > PERMISSION_MODE_RANK[targetDefault] &&
			!record.keepSourceAgentPermissionMode
		)
			portable.taskAgentPermissionMode = targetDefault;
		const portableClosureSummary =
			snapshot.boardColumnId === "trash" && source.taskClosureSummary
				? {
						...sanitizeTaskClosureRecordForPortableArchive(source.taskClosureSummary),
						// 重绑 taskIdentity 到本机新卡身份，防止 readTaskClosureHistory 写错来源桶或与本机既有记录冲突。
						taskIdentity: {
							workspaceId: record.target.workspaceId,
							taskId: record.reservedTargetTaskId,
							taskIncarnationCreatedAtEpochMs: createdAt,
						},
					}
				: undefined;
		return {
			...portable,
			// 主会话绑定不在这里带：要看会话导入的结果（激活时随会话摘要一起写），复制为独立任务时不带。
			id: record.reservedTargetTaskId,
			title: source.title,
			prompt: source.prompt,
			startInPlanMode: source.startInPlanMode,
			baseRef: source.baseRef,
			worktreeMode: "branch",
			createdAt,
			updatedAt: createdAt,
			...(portableClosureSummary ? { taskClosureSummary: portableClosureSummary } : {}),
			taskPeerInstanceOwnershipTransfer: transferOf(record, "awaiting_source_release"),
		};
	};

	const insertTargetCardIfMissing = async (
		record: PeerTaskClaimRecord,
		card: RuntimeBoardCard,
		columnId: RuntimeBoardColumnId,
	) => {
		const registry = await ensureWorkspaceTaskExecutionFenceRegistryInitializedFromBoard(
			record.target.workspaceId,
			() => loadWorkspaceBoardById(record.target.workspaceId),
		);
		// 收紧先改登记再写卡。
		registry.setTaskPeerInstanceOwnershipTransfer(card.id, card.taskPeerInstanceOwnershipTransfer);
		try {
			await mutateWorkspaceState(
				record.target.workspacePath,
				intentFor(PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND),
				(state) => {
					const existing = state.board.columns
						.flatMap((column) => column.cards)
						.find((candidate) => candidate.id === card.id);
					if (existing) {
						if (
							existing.createdAt !== card.createdAt ||
							existing.taskPeerInstanceOwnershipTransfer?.claimId !== record.claimId
						)
							throw new PeerTaskClaimMaterializationError("本机看板上已经有同号的另一张卡。");
						return { board: state.board, value: undefined, save: false };
					}
					const targetColumnId = state.board.columns.some((column) => column.id === columnId)
						? columnId
						: "backlog";
					return {
						board: {
							...state.board,
							columns: state.board.columns.map((column) =>
								column.id === targetColumnId ? { ...column, cards: [card, ...column.cards] } : column,
							),
						},
						value: undefined,
					};
				},
			);
		} catch (error) {
			const board = await loadWorkspaceBoardById(record.target.workspaceId);
			const actual = board.columns.flatMap((column) => column.cards).find((candidate) => candidate.id === card.id);
			registry.setTaskPeerInstanceOwnershipTransfer(card.id, actual?.taskPeerInstanceOwnershipTransfer);
			throw error;
		}
		broadcastTarget(record);
	};

	// 按冻结时的卡片快照在本机建卡（被围栏、新代次）。创建时间先落进记录，重试时按它找卡（I5）。
	const insertTargetCardFromSnapshot = async (
		record: PeerTaskClaimRecord,
		manifest: NonNullable<PeerTaskClaimRecord["manifest"]>,
	): Promise<RuntimeBoardCard> => {
		const cardBlob = manifest.blobs.find((blob) => blob.kind === "task_card_snapshot");
		if (!cardBlob) throw new PeerTaskClaimMaterializationError("材料里没有卡片快照。");
		const parsedSnapshot = peerTaskClaimCardSnapshotSchema.safeParse(
			JSON.parse((await readPeerTaskClaimMaterialBlob(record.claimId, cardBlob.sha256)).toString("utf8")),
		);
		if (!parsedSnapshot.success) throw new PeerTaskClaimMaterializationError("材料里的卡片快照格式不对。");
		const snapshot: { boardColumnId: RuntimeBoardColumnId; card: RuntimeBoardCard } = parsedSnapshot.data;
		const createdAt = record.targetTaskIncarnationCreatedAtEpochMs ?? now();
		const withIncarnation =
			record.targetTaskIncarnationCreatedAtEpochMs === null
				? ((await update(record.claimId, () => ({ targetTaskIncarnationCreatedAtEpochMs: createdAt }))) ?? record)
				: record;
		const card = await buildTargetCard(withIncarnation, snapshot, createdAt);
		await insertTargetCardIfMissing(withIncarnation, card, snapshot.boardColumnId);
		return card;
	};

	const materialize = async (record: PeerTaskClaimRecord): Promise<PeerTaskClaimRecord> => {
		const manifest = record.manifest;
		if (!manifest || !record.manifestSha256) throw new PeerTaskClaimMaterializationError("缺少材料清单。");
		const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(record.target.workspaceId);
		if (!scope || scope.repoPath !== record.target.workspacePath)
			throw new PeerTaskClaimMaterializationError("目标项目已不在本机登记，或路径已变化。");
		const repoPath = scope.repoPath;
		const git = manifest.git;
		if (!git) {
			// 只迁卡片：没有工作树要物化，建好被围栏的卡就算物化完成；回读证据的 Git 三项为 null。
			await insertTargetCardFromSnapshot(record, manifest);
			return (
				(await update(record.claimId, () => ({
					phase: "materialized",
					readbackEvidence: {
						manifestSha256: record.manifestSha256 as string,
						headCommit: null,
						indexTree: null,
						worktreeTree: null,
						verifiedBlobSha256s: record.verifiedBlobSha256s,
					},
					lastError: null,
				}))) ?? record
			);
		}
		const objectFormat = await runGit(repoPath, ["rev-parse", "--show-object-format"]);
		if ((objectFormat.ok && objectFormat.stdout === "sha256" ? "sha256" : "sha1") !== git.objectFormat)
			throw new PeerTaskClaimMaterializationError("本机仓库与来源仓库的对象格式不同（sha1 / sha256）。");
		const fetched = await fetchVerifiedGitBundleIntoRefNamespace({
			repoPath,
			bundlePath: peerTaskClaimMaterialBlobPath(record.claimId, git.bundleBlobSha256),
			sourceRefNames: git.sourceRefNames,
			targetRefNamespace: ["task-peer-claims", record.claimId, record.reservedTargetTaskId],
			allowSiblingTransferRefsOfSameBatch: record.batchId !== null,
		});
		if (
			fetched.head !== git.headCommit ||
			fetched.index !== git.indexCommit ||
			fetched.worktree !== git.worktreeCommit
		)
			throw new PeerTaskClaimMaterializationError("bundle 里的提交与材料清单不一致。");
		const card = await insertTargetCardFromSnapshot(record, manifest);
		const ensured = await ensureTaskWorktreeIfDoesntExist({
			cwd: repoPath,
			taskId: record.reservedTargetTaskId,
			baseRef: card.baseRef,
			worktreeMode: "branch",
		});
		if (!ensured.ok) throw new PeerTaskClaimMaterializationError(`物化工作树失败：${ensured.error ?? "未知原因"}`);
		const worktreePath = ensured.path;
		// HEAD 在命名分支上、本机又没有同名分支时才建分支，否则保持 detached。
		// 分支名来自来源的清单，按不可信输入处理：必须是合法分支名、不以 - 开头，参数放在 --end-of-options 之后。
		const branchName = git.headBranchName;
		const branchNameIsSafe =
			branchName !== null &&
			!branchName.startsWith("-") &&
			(await runGit(repoPath, ["check-ref-format", "--branch", branchName])).ok;
		if (branchName && branchNameIsSafe) {
			const current = await runGit(worktreePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
			if (!(current.ok && current.stdout === branchName)) {
				const exists = await runGit(repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
				if (!exists.ok) {
					// 先记下再建：中断后丢弃时也能把它删掉。
					await update(record.claimId, () => ({ createdLocalBranchName: branchName }));
					const created = await runGit(repoPath, ["branch", "--end-of-options", branchName, git.headCommit]);
					if (created.ok) await runGit(worktreePath, ["symbolic-ref", "HEAD", `refs/heads/${branchName}`]);
				}
			}
		}
		const verification = await verifyGitWorkingStateMatchesTrees({
			worktreePath,
			expected: {
				headCommit: git.headCommit,
				indexTree: git.indexTree,
				worktreeTree: git.worktreeTree,
			},
		});
		if (!verification.matches) {
			// 物化半途中断留下的工作树（HEAD 已是来源 HEAD）：删掉重来，作业下一轮会重新物化。HEAD 都对不上的，
			// 是预留任务号下原有的一份工作树，不属于本次认领，保留不动。
			const head = await runGit(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
			if (head.ok && head.stdout === git.headCommit) {
				const deleted = await deleteTaskWorktree({
					repoPath,
					taskId: record.reservedTargetTaskId,
					worktreeMode: "branch",
					skipTaskPatchCaptureBeforeRemoval: true,
				});
				if (!deleted.ok) throw new Error(`清理核对不一致的工作树失败：${deleted.error ?? "未知原因"}`);
			}
			throw new PeerTaskClaimMaterializationError(`回读核对不一致：${verification.mismatches.join("；")}`);
		}
		const next = await update(record.claimId, () => ({
			phase: "materialized",
			readbackEvidence: {
				manifestSha256: record.manifestSha256 as string,
				headCommit: git.headCommit,
				indexTree: git.indexTree,
				worktreeTree: git.worktreeTree,
				verifiedBlobSha256s: record.verifiedBlobSha256s,
			},
			lastError: null,
		}));
		return next ?? record;
	};

	// ── 激活时导入会话 ───────────────────────────────────────────────────────────────
	// A 已确认迁出之后才导入：撤权丢弃只发生在 commit 之前，那时本机原生存储里还没有任何来自来源的对话。
	// 每一步都可重放：原生落位对同内容幂等（Codex 带归属标记），摘要按确定的 ID 覆盖本次认领自己的条目。
	type PreparedClaimedTaskSessionImport = {
		sourceSummaries: RuntimeTaskSessionSummary[];
		sourceCardId: string;
		sourceMainTaskConversationSessionId: string;
		targetWorktreePath: string;
		importedNativeConversations: ImportedPeerTaskNativeConversation[];
		failureReasonBySessionId: Map<string, string>;
		nativeConversationDivergencesBySessionId: Map<string, PeerTaskClaimNativeConversationDivergence>;
		mainSessionFallbackHandoverMaterial: PeerTaskMainSessionFallbackHandoverMaterial | null;
		importedTurnCheckpointCommitsBySourceSessionId: PeerTaskImportedTurnCheckpointCommits;
		agentPermissionModeCeiling: RuntimeTaskAgentPermissionMode;
		notices: PeerTaskReleaseNotice[];
	};

	const prepareClaimedTaskSessionImport = async (
		record: PeerTaskClaimRecord,
	): Promise<PreparedClaimedTaskSessionImport | null> => {
		const manifest = record.manifest;
		const isDoneReadOnlyArchive =
			record.transferMode === "done_read_only_archive" || manifest?.boardColumnId === "trash";
		if (!manifest) return null;
		const git = manifest.git;
		const sessionsBlob = manifest.blobs.find((blob) => blob.kind === "task_session_summaries");
		const cardBlob = manifest.blobs.find((blob) => blob.kind === "task_card_snapshot");
		if (!sessionsBlob || !cardBlob) return null;
		const snapshot = peerTaskClaimCardSnapshotSchema.parse(
			JSON.parse((await readPeerTaskClaimMaterialBlob(record.claimId, cardBlob.sha256)).toString("utf8")),
		);
		const notices: PeerTaskReleaseNotice[] = [];
		// 逐条解析：一条不兼容的摘要不连累其他会话。
		const rawSummaries: unknown = JSON.parse(
			(await readPeerTaskClaimMaterialBlob(record.claimId, sessionsBlob.sha256)).toString("utf8"),
		);
		const sourceSummaries: RuntimeTaskSessionSummary[] = [];
		const rawSummaryTaskIds: string[] = [];
		for (const raw of Array.isArray(rawSummaries) ? rawSummaries : []) {
			const rawTaskId = (raw as { taskId?: unknown } | null)?.taskId;
			if (typeof rawTaskId === "string" && rawTaskId) rawSummaryTaskIds.push(rawTaskId);
			const parsed = runtimeTaskSessionSummarySchema.safeParse(raw);
			if (parsed.success) sourceSummaries.push(parsed.data);
			else
				notices.push({
					code: "session_summary_unreadable",
					message: "来源有一条会话摘要格式无法识别，没有迁过来。",
				});
		}
		const hasPlansOrHandoverBlob = manifest.blobs.some(
			(blob) =>
				blob.kind === "side_store_snapshot" &&
				(blob.label === PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL ||
					blob.label === MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL),
		);
		// 纯空白 Backlog card_only 卡（无 Git、非 Done、无任何会话与 Plan/交接材料）跳过会话导入；
		// 无工作树但携带会话/Plan 的离线胶囊仍完整导入只读摘要、时间戳、交接材料与 Plans。
		if (!git && !isDoneReadOnlyArchive && sourceSummaries.length === 0 && !hasPlansOrHandoverBlob) return null;
		const pathInfo = git
			? await getTaskWorkspacePathInfo({
					cwd: record.target.workspacePath,
					taskId: record.reservedTargetTaskId,
					baseRef: git.headCommit,
					worktreeMode: "branch",
				})
			: { exists: false, path: record.target.workspacePath };
		if (!isDoneReadOnlyArchive && !pathInfo.exists) throw new Error("本机工作树不存在，无法导入会话。");
		// 主会话 fallback 时交给新会话的计划正文与最后一条回复（旧版来源不带；读不出来就不带，不拦导入）。
		const fallbackMaterialBlob = manifest.blobs.find(
			(blob) => blob.kind === "side_store_snapshot" && blob.label === MAIN_SESSION_FALLBACK_HANDOVER_MATERIAL_LABEL,
		);
		const mainSessionFallbackHandoverMaterial = fallbackMaterialBlob
			? await readPeerTaskClaimMaterialBlob(record.claimId, fallbackMaterialBlob.sha256)
					.then((bytes) => {
						const parsed = peerTaskMainSessionFallbackHandoverMaterialSchema.safeParse(
							JSON.parse(bytes.toString("utf8")),
						);
						return parsed.success ? parsed.data : null;
					})
					.catch(() => null)
			: null;
		const failureReasonBySessionId = new Map<string, string>();
		const nativeConversationDivergencesBySessionId = new Map<string, PeerTaskClaimNativeConversationDivergence>();
		for (const notice of manifest.notices)
			if (notice.taskConversationSessionId)
				failureReasonBySessionId.set(notice.taskConversationSessionId, notice.message);
		const sourceMainTaskConversationSessionId = resolveMainTaskConversationSessionId(snapshot.card);
		const importNativeConversation = deps.importNativeConversationArchive ?? importPeerTaskNativeConversationArchive;
		const importedNativeConversations: ImportedPeerTaskNativeConversation[] = [];
		// 主会话先导：侧会话多是从主会话分叉的，主会话的 rollout 先在本机落位，侧会话的分页读取依赖就直接用它。
		const nativeBlobs = manifest.blobs
			.filter((blob) => blob.kind === "native_conversation_archive" && blob.label)
			.sort((left, right) => {
				const rightIncludesMain =
					right.label === sourceMainTaskConversationSessionId ||
					(right.sharedLabels?.includes(sourceMainTaskConversationSessionId) ?? false);
				const leftIncludesMain =
					left.label === sourceMainTaskConversationSessionId ||
					(left.sharedLabels?.includes(sourceMainTaskConversationSessionId) ?? false);
				return Number(rightIncludesMain) - Number(leftIncludesMain);
			});
		for (const blob of nativeBlobs) {
			const primaryLabel = blob.label as string;
			const targetSessionLabels = blob.sharedLabels?.length
				? [...new Set([primaryLabel, ...blob.sharedLabels])]
				: [primaryLabel];
			const sourceIdentity = sourceSummaries.find(
				(summary) => summary.taskId === primaryLabel,
			)?.agentNativeConversationSessionIdentity;
			try {
				if (!sourceIdentity) throw new Error("来源摘要里没有这个会话的原生身份。");
				const imported = await importNativeConversation({
					archivePath: peerTaskClaimMaterialBlobPath(record.claimId, blob.sha256),
					targetWorktreePath: pathInfo.exists ? pathInfo.path : null,
					scratchDirectoryPath: join(
						peerTaskClaimMaterialDirectoryPath(record.claimId),
						`native-import-${blob.sha256}`,
					),
					now: now(),
					expectedTaskConversationSessionId: primaryLabel,
					expectedNativeSessionId: sourceIdentity.nativeSessionId,
					importOwnerKey: record.claimId,
					...(isDoneReadOnlyArchive || !pathInfo.exists ? { mode: "read_only_history_only" as const } : {}),
					registry: harnessRegistry,
				});
				importedNativeConversations.push(imported);
				// 多条看板会话共用同一原生 UUID：原生存储只落盘一次，其余会话核对原生身份一致后共享绑定。
				for (const sharedLabel of targetSessionLabels) {
					if (sharedLabel === primaryLabel) continue;
					const siblingSummary = sourceSummaries.find((summary) => summary.taskId === sharedLabel);
					const siblingIdentity = siblingSummary?.agentNativeConversationSessionIdentity;
					if (
						siblingSummary?.agentId === imported.agentId &&
						siblingIdentity?.nativeSessionId === imported.identity.nativeSessionId
					) {
						importedNativeConversations.push({
							...imported,
							taskConversationSessionId: sharedLabel,
						});
					} else {
						failureReasonBySessionId.set(sharedLabel, "原生对话共享清单里的会话身份与来源摘要不一致。");
					}
				}
			} catch (error) {
				if (isHarnessNativeConversationDivergedError(error)) {
					for (const sessionLabel of targetSessionLabels) {
						const summaryForLabel = sourceSummaries.find((summary) => summary.taskId === sessionLabel);
						const nativeIdForLabel =
							summaryForLabel?.agentNativeConversationSessionIdentity?.nativeSessionId ??
							sourceIdentity?.nativeSessionId ??
							error.nativeSessionId ??
							sessionLabel;
						nativeConversationDivergencesBySessionId.set(sessionLabel, {
							taskConversationSessionId: sessionLabel,
							agentId: error.agentId || summaryForLabel?.agentId || "codex",
							nativeSessionId: nativeIdForLabel,
							isMainSession: sessionLabel === sourceMainTaskConversationSessionId,
							summaryMessage: error.message,
							divergences: error.divergences.map((item) => ({
								nativeSessionId: item.nativeSessionId,
								reason: item.reason,
								detail: item.detail,
							})),
						});
						failureReasonBySessionId.set(sessionLabel, error.message);
					}
				} else {
					const message = `原生对话没能导入本机：${error instanceof Error ? error.message : String(error)}`;
					for (const sessionLabel of targetSessionLabels) {
						failureReasonBySessionId.set(sessionLabel, message);
					}
				}
			}
		}
		// 通过 HarnessPortabilityAdapter SPI 导入各 L4 适配器专属附属资产（例如 Claude 文件备份）：
		// 只给原生对话导进来了的会话落位，本机已有内容不同的同名文件不覆盖，失败只记提示。
		const seenImportAuxKeys = new Set<string>();
		for (const importedConversation of importedNativeConversations) {
			const adapter = harnessRegistry.getAdapter(importedConversation.agentId);
			for (const spec of adapter?.auxiliaryArtifactSpecs ?? []) {
				const specKey = `${importedConversation.agentId}:${spec.sideStoreLabel}`;
				if (seenImportAuxKeys.has(specKey)) continue;
				seenImportAuxKeys.add(specKey);
				const auxBlob = manifest.blobs.find(
					(blob) => blob.kind === "side_store_snapshot" && blob.label === spec.sideStoreLabel,
				);
				if (!auxBlob) continue;
				const importedIdsForAgent = new Set(
					importedNativeConversations
						.filter((conversation) => conversation.agentId === importedConversation.agentId)
						.map((conversation) => conversation.identity.nativeSessionId),
				);
				if (importedIdsForAgent.size === 0) continue;
				try {
					const auxResult = await spec.importArchive({
						archivePath: peerTaskClaimMaterialBlobPath(record.claimId, auxBlob.sha256),
						importedNativeSessionIds: importedIdsForAgent,
						targetWorkspaceId: record.target.workspaceId,
						targetTaskId: record.reservedTargetTaskId,
						targetWorktreePath: pathInfo.exists ? pathInfo.path : null,
					});
					notices.push(...auxResult.notices);
				} catch (error) {
					notices.push({
						code: spec.failureImportNoticeCode,
						message: `${spec.displayName}没能导入本机：${error instanceof Error ? error.message : String(error)}`,
					});
				}
			}
		}
		// 任务 Plan 双写落位：同步本机 ~/.claude/plans/（冲突不覆盖）+ 本任务 Canonical Plan Store。
		const taskPlansBlob = manifest.blobs.find(
			(blob) => blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_CLAUDE_PLANS_MATERIAL_LABEL,
		);
		if (taskPlansBlob)
			try {
				const importedPlans = await importPeerTaskPlansArchive({
					archivePath: peerTaskClaimMaterialBlobPath(record.claimId, taskPlansBlob.sha256),
					targetWorkspaceId: record.target.workspaceId,
					targetTaskId: record.reservedTargetTaskId,
					targetTaskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs ?? now(),
					now: now(),
				});
				if (importedPlans.claudePlansSkippedDifferentCount > 0) {
					notices.push({
						code: "task_claude_plans_partially_imported",
						message: `有 ${importedPlans.claudePlansSkippedDifferentCount} 个 ~/.claude/plans/ 文件与本机已有同名文件不同，保留本机副本并将随迁版本保存到了任务 Canonical Plan Store。`,
					});
				}
			} catch (error) {
				notices.push({
					code: "task_plans_not_imported",
					message: `任务的 Plan 文件没能导入本机：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		// turn checkpoint：先抓进本次认领的暂存命名空间，会话摘要按抓到的提交接上；摘要写完再发布到本机会话的命名空间。
		const checkpointBlob = manifest.blobs.find(
			(blob) => blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
		);
		let importedTurnCheckpointCommitsBySourceSessionId: PeerTaskImportedTurnCheckpointCommits = new Map();
		if (checkpointBlob)
			try {
				const fetchedTurnCheckpointCommits = await fetchPeerTaskTurnCheckpointBundleIntoClaimStaging({
					repoPath: record.target.workspacePath,
					bundlePath: peerTaskClaimMaterialBlobPath(record.claimId, checkpointBlob.sha256),
					claimId: record.claimId,
					// 与来源打包的会话集合同口径：卡 ID、主会话 ID，以及摘要里的全部会话（含本机解析不了的那几条），
					// 否则一条不兼容的摘要会让整份 checkpoint 被拒。只有原生续接的会话才会发布。
					sourceTaskConversationSessionIds: new Set([
						snapshot.card.id,
						...(snapshot.card.mainTaskConversationSessionId ? [snapshot.card.mainTaskConversationSessionId] : []),
						...sourceSummaries.map((summary) => summary.taskId),
						...rawSummaryTaskIds,
					]),
				});
				const { formerMainTargetSessionId } = resolvePeerTaskFormerMainTargetSessionId({
					claimId: record.claimId,
					sourceSummaries,
					sourceCardId: snapshot.card.id,
					targetCardId: record.reservedTargetTaskId,
					sourceMainTaskConversationSessionId,
					importedNativeConversations,
					preserveReadOnlySummariesForDoneArchive: isDoneReadOnlyArchive,
				});
				const filtered = await excludeImportedTurnCheckpointsConflictingWithLocalRefs({
					repoPath: record.target.workspacePath,
					importedCommitsBySourceSessionId: fetchedTurnCheckpointCommits,
					expectedTargetSessionIdOf: (sourceSessionId) =>
						sourceSessionId === snapshot.card.id ? formerMainTargetSessionId : sourceSessionId,
				});
				importedTurnCheckpointCommitsBySourceSessionId = filtered.importedCommitsBySourceSessionId;
				if (filtered.excludedTurnCount)
					notices.push({
						code: "turn_checkpoints_partially_imported",
						message: `有 ${filtered.excludedTurnCount} 个轮次的工作区快照与本机同一会话已有的快照冲突，保留本机的、没有导入迁来的。`,
					});
			} catch (error) {
				notices.push({
					code: "turn_checkpoints_not_imported",
					message: `各轮的工作区快照（turn checkpoint）没能导入本机（看不到迁移之前那一轮的改动）：${error instanceof Error ? error.message : String(error)}`,
				});
			}
		return {
			sourceSummaries,
			sourceCardId: snapshot.card.id,
			sourceMainTaskConversationSessionId,
			targetWorktreePath: pathInfo.path,
			importedNativeConversations,
			failureReasonBySessionId,
			nativeConversationDivergencesBySessionId,
			mainSessionFallbackHandoverMaterial,
			importedTurnCheckpointCommitsBySourceSessionId,
			agentPermissionModeCeiling: resolveClaimedTaskAgentPermissionModeCeiling(
				record,
				resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
					(await loadRuntimeConfig(record.target.workspacePath)).agentAutonomousModeEnabled,
				),
				snapshot.card.taskAgentPermissionMode,
			),
			notices,
		};
	};

	const importSessionsBeforeActivation = async (
		record: PeerTaskClaimRecord,
		options?: { armRestorationContinuationGuardOnImportedSummaries?: boolean },
	): Promise<PeerTaskClaimRecord> => {
		if (record.sessionImport) return record;
		const isDoneReadOnlyArchive =
			record.transferMode === "done_read_only_archive" || record.manifest?.boardColumnId === "trash";
		let sessionImport: NonNullable<PeerTaskClaimRecord["sessionImport"]>;
		// 摘要写成之后，暂存的 checkpoint ref 可能是摘要所指提交唯一的引用：之后出错也不能删。
		let sessionSummariesWritten = false;
		try {
			const prepared = await prepareClaimedTaskSessionImport(record);
			const written = prepared
				? await mutateWorkspaceState(
						record.target.workspacePath,
						intentFor(PEER_INSTANCE_TASK_CLAIM_TASK_MUTATION_INTENT_KIND),
						(state) => {
							const card = state.board.columns
								.flatMap((column) => column.cards)
								.find((candidate) => candidate.id === record.reservedTargetTaskId);
							if (
								card?.createdAt !== record.targetTaskIncarnationCreatedAtEpochMs ||
								card.taskPeerInstanceOwnershipTransfer?.claimId !== record.claimId
							)
								return { board: state.board, value: null, save: false };
							// 在锁内判定会话 ID 是否被本机别的卡占着：侧会话沿用来源 ID，A→B→A 时会撞上已迁出卡保留的侧会话。
							const result = buildPeerTaskImportedSessionSummaries({
								claimId: record.claimId,
								sourceSummaries: prepared.sourceSummaries,
								sourceCardId: prepared.sourceCardId,
								targetCardId: record.reservedTargetTaskId,
								sourceMainTaskConversationSessionId: prepared.sourceMainTaskConversationSessionId,
								targetWorktreePath: prepared.targetWorktreePath,
								importedNativeConversations: prepared.importedNativeConversations,
								nativeConversationFailureReasonBySessionId: prepared.failureReasonBySessionId,
								nativeConversationDivergencesBySessionId: prepared.nativeConversationDivergencesBySessionId,
								mainSessionFallbackHandoverMaterial: prepared.mainSessionFallbackHandoverMaterial,
								importedTurnCheckpointCommitsBySourceSessionId:
									prepared.importedTurnCheckpointCommitsBySourceSessionId,
								armRestorationContinuationGuardOnImportedSummaries:
									options?.armRestorationContinuationGuardOnImportedSummaries === true,
								preserveReadOnlySummariesForDoneArchive: isDoneReadOnlyArchive,
								isSessionIdOccupiedByAnotherTask: (sessionId) => {
									const existing = state.sessions[sessionId];
									return Boolean(
										existing &&
											existing.taskConversationSessionMetadata?.workspaceTaskId !==
												record.reservedTargetTaskId,
									);
								},
								tightenTaskAgentPermissionMode: (mode) =>
									PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[prepared.agentPermissionModeCeiling]
										? prepared.agentPermissionModeCeiling
										: mode,
								registry: harnessRegistry,
								now: now(),
							});
							const binding = result.mainTaskConversationSessionIdBinding;
							return {
								board: {
									...state.board,
									columns: state.board.columns.map((column) => ({
										...column,
										cards: column.cards.map((candidate) => {
											if (candidate.id !== record.reservedTargetTaskId) return candidate;
											const { mainTaskConversationSessionId: _previous, ...rest } = candidate;
											return binding ? { ...rest, mainTaskConversationSessionId: binding } : rest;
										}),
									})),
								},
								sessions: { ...state.sessions, ...result.sessions },
								value: result,
							};
						},
					)
				: null;
			const result = written?.value ?? null;
			sessionSummariesWritten = result !== null;
			const checkpointNotices: PeerTaskReleaseNotice[] = [];
			if (prepared?.importedTurnCheckpointCommitsBySourceSessionId.size)
				try {
					// 摘要已写成指向本机会话的 ref：在激活之前发布。重放时（摘要写完、发布之前中断）重抓重写，结果相同。
					const published = result
						? await publishPeerTaskTurnCheckpointsFromClaimStaging({
								repoPath: record.target.workspacePath,
								claimId: record.claimId,
								importedCommitsBySourceSessionId: prepared.importedTurnCheckpointCommitsBySourceSessionId,
								targetSessionIdBySourceSessionId: result.targetSessionIdBySourceSessionId,
								nativelyContinuedTargetSessionIds: new Set(result.nativelyContinuedTargetSessionIds),
							})
						: null;
					if (!result)
						await deletePeerTaskClaimTurnCheckpointStagingRefs(record.target.workspacePath, record.claimId);
					if (published?.conflictingRefCount)
						checkpointNotices.push({
							code: "turn_checkpoints_partially_imported",
							message: `有 ${published.conflictingRefCount} 个轮次的工作区快照与本机同一会话同时写入的快照冲突，保留本机的、没有覆盖（迁来的提交仍由认领的暂存 ref 保留）。`,
						});
				} catch (error) {
					// 发布失败时保留暂存 ref：摘要指向的提交因此不会被回收，「上一轮的改动」仍按提交读得出来。
					checkpointNotices.push({
						code: "turn_checkpoints_not_imported",
						message: `各轮的工作区快照（turn checkpoint）没能发布到本机会话：${error instanceof Error ? error.message : String(error)}`,
					});
				}
			if (result && Object.keys(result.sessions).length)
				await deps.hydrateImportedTaskSessionSummaries?.(
					record.target.workspaceId,
					record.target.workspacePath,
					result.sessions,
				);
			sessionImport = {
				completedAtEpochMs: now(),
				mainSessionContinuation: result?.mainSessionContinuation ?? "no_session",
				notices: [...(prepared?.notices ?? []), ...(result?.notices ?? []), ...checkpointNotices],
				freshMainSessionHandover: result?.freshMainSessionHandover ?? null,
				targetSessionIdBySourceSessionId: result?.targetSessionIdBySourceSessionId ?? {
					[record.sourceTask.taskId]: record.reservedTargetTaskId,
				},
				nativelyContinuedTargetSessionIds: result?.nativelyContinuedTargetSessionIds ?? [],
				nativeConversationDivergences: result?.nativeConversationDivergences ?? [],
			};
		} catch (error) {
			// 会话导入失败不拦激活：执行归属已经在本机，卡片与工作树都是好的；主会话下次启动按全新会话开始。
			deps.warn(`[peer-task-claim] 导入会话失败 claim=${record.claimId} ${String(error)}`);
			// 摘要没写成，暂存的 checkpoint 用不上了；写成了就保留（摘要可能正指着只由暂存 ref 引用的提交）。
			if (!sessionSummariesWritten)
				await deletePeerTaskClaimTurnCheckpointStagingRefs(record.target.workspacePath, record.claimId).catch(
					() => undefined,
				);
			sessionImport = {
				completedAtEpochMs: now(),
				mainSessionContinuation: "fresh_session",
				notices: [
					{
						code: "session_import_failed",
						message: `会话没能导入，下次启动是全新会话：${error instanceof Error ? error.message : String(error)}`,
					},
				],
				freshMainSessionHandover: null,
				targetSessionIdBySourceSessionId: { [record.sourceTask.taskId]: record.reservedTargetTaskId },
				nativelyContinuedTargetSessionIds: [],
				nativeConversationDivergences: [],
			};
		}
		return (await update(record.claimId, () => ({ sessionImport }))) ?? record;
	};

	// 附属存储在会话导入之后（要用会话 ID 映射）、激活之前导入。逐个存储打完成标记，任何失败只进提示。
	const importSideStoresBeforeActivation = async (record: PeerTaskClaimRecord): Promise<PeerTaskClaimRecord> => {
		if (record.sideStoreImport?.completedAtEpochMs || !record.manifest) return record;
		if (record.targetTaskIncarnationCreatedAtEpochMs === null) return record;
		const transfers =
			deps.sideStoreTransfers ??
			createPeerTaskSideStoreTransfers({
				importExploratoryFindings: deps.importExploratoryFindingsFromPeerInstanceClaim ?? null,
			});
		const mapping = record.sessionImport?.targetSessionIdBySourceSessionId ?? {};
		const targetSessionIdBySourceSessionId: Record<string, string> = {
			[record.sourceTask.taskId]: record.reservedTargetTaskId,
			...mapping,
		};
		const nativelyContinuedTargetSessionIds = new Set(record.sessionImport?.nativelyContinuedTargetSessionIds ?? []);
		// findings 轮次锚的 turnCheckpointCommit：本机这个会话的 checkpoint 里有这个提交（随认领迁过来并发布了）才沿用。
		const turnCheckpointCommitsByTargetSessionId = record.manifest.blobs.some(
			(blob) => blob.kind === "side_store_snapshot" && blob.label === PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL,
		)
			? await readTurnCheckpointCommitsOfTargetSessions(
					record.target.workspacePath,
					nativelyContinuedTargetSessionIds,
				)
			: new Map<string, Set<string>>();
		let current = record;
		// 来源卡的关系邻域快照（只读，给界面显示）：另存一个文件，材料随后会删。读不出来只提示一次。
		const neighborhoodBlob = record.manifest.blobs.find(
			(candidate) =>
				candidate.kind === "side_store_snapshot" && candidate.label === SOURCE_RELATION_NEIGHBORHOOD_SNAPSHOT_LABEL,
		);
		if (neighborhoodBlob && record.sourceRelationNeighborhoodSnapshotState === null) {
			const stored = await readPeerTaskClaimMaterialBlob(record.claimId, neighborhoodBlob.sha256)
				.then(async (bytes) => {
					const parsed = peerTaskClaimSourceRelationNeighborhoodSnapshotSchema.safeParse(
						JSON.parse(bytes.toString("utf8")),
					);
					if (!parsed.success) return false;
					await writePeerTaskClaimSourceRelationNeighborhoodSnapshot(record.claimId, parsed.data);
					return true;
				})
				.catch(() => false);
			current =
				(await update(record.claimId, (latest) => ({
					sourceRelationNeighborhoodSnapshotState: stored ? "stored" : "unreadable",
					...(stored
						? {}
						: {
								notices: [
									...latest.notices,
									{
										code: "source_relation_neighborhood_unreadable",
										message: "来源卡的关系快照读不出来，本机卡上不显示来源实例上的关系。",
									},
								],
							}),
				}))) ?? current;
		}
		for (const transfer of transfers) {
			const progress = current.sideStoreImport ?? { completedStoreNames: [], notices: [], completedAtEpochMs: null };
			if (progress.completedStoreNames.includes(transfer.storeName)) continue;
			const blob = record.manifest.blobs.find(
				(candidate) => candidate.kind === "side_store_snapshot" && candidate.label === transfer.storeName,
			);
			const notices: PeerTaskReleaseNotice[] = [];
			// 文件锁超时之类的瞬时失败重试几次；仍不行才记提示放弃这一项（材料随后会删，不再有重试资格）。
			for (let attempt = 1; blob && attempt <= SIDE_STORE_IMPORT_ATTEMPT_LIMIT; attempt += 1)
				try {
					const result = await importPeerTaskSideStoreArchive({
						transfer,
						context: {
							claimId: record.claimId,
							sourcePersistentKanbanInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
							sourceKanbanInstanceDisplayName: record.sourcePeerInstance.displayName,
							sourceTask: record.sourceTask,
							targetWorkspaceId: record.target.workspaceId,
							targetRepositoryPath: record.target.workspacePath,
							targetTaskId: record.reservedTargetTaskId,
							targetTaskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
							mapTaskConversationSessionId: (sourceSessionId) =>
								targetSessionIdBySourceSessionId[sourceSessionId] ?? null,
							isTargetTaskConversationSessionNativelyContinued: (targetSessionId) =>
								nativelyContinuedTargetSessionIds.has(targetSessionId),
							isTurnCheckpointCommitRetainedForTargetSession: (targetSessionId, commit) =>
								turnCheckpointCommitsByTargetSessionId.get(targetSessionId)?.has(commit) ?? false,
							now: now(),
						},
						archivePath: peerTaskClaimMaterialBlobPath(record.claimId, blob.sha256),
						scratchDirectoryPath: join(
							peerTaskClaimMaterialDirectoryPath(record.claimId),
							`side-store-${transfer.storeName}`,
						),
					});
					notices.push(
						...result.notices.map((message) => ({
							code: "side_store_partially_imported",
							message,
							sideStoreName: transfer.storeName,
						})),
					);
					break;
				} catch (error) {
					if (attempt < SIDE_STORE_IMPORT_ATTEMPT_LIMIT) {
						await sleep(SIDE_STORE_IMPORT_RETRY_DELAY_MS * attempt);
						continue;
					}
					deps.warn(
						`[peer-task-claim] 导入${transfer.storeDisplayName}失败 claim=${record.claimId} ${String(error)}`,
					);
					notices.push({
						code: "side_store_not_imported",
						message: `${transfer.storeDisplayName}没能导入：${error instanceof Error ? error.message : String(error)}`,
						sideStoreName: transfer.storeName,
					});
				}
			current =
				(await update(record.claimId, (latest) => {
					const previous = latest.sideStoreImport ?? progress;
					return {
						sideStoreImport: {
							completedStoreNames: [...previous.completedStoreNames, transfer.storeName],
							notices: [...previous.notices, ...notices],
							completedAtEpochMs: null,
						},
					};
				})) ?? current;
		}
		// 受管暂存区（KANBAN_TASK_SCRATCH_DIR）导入：接收端再次过排除策略（防篡改胶囊夹带凭据），冲突不覆盖。
		{
			const progress = current.sideStoreImport ?? { completedStoreNames: [], notices: [], completedAtEpochMs: null };
			if (!progress.completedStoreNames.includes(PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL)) {
				const scratchBlob = record.manifest.blobs.find(
					(candidate) =>
						candidate.kind === "side_store_snapshot" && candidate.label === PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
				);
				const scratchNotices: PeerTaskReleaseNotice[] = [];
				if (scratchBlob) {
					try {
						const importedScratch = await importPeerTaskScratchDirArchive({
							archivePath: peerTaskClaimMaterialBlobPath(record.claimId, scratchBlob.sha256),
							targetWorkspaceId: record.target.workspaceId,
							targetTaskId: record.reservedTargetTaskId,
						});
						scratchNotices.push(...importedScratch.notices);
					} catch (error) {
						scratchNotices.push({
							code: "task_scratch_dir_not_imported",
							sideStoreName: PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL,
							message: `受管暂存区没能导入本机：${error instanceof Error ? error.message : String(error)}`,
						});
					}
				}
				current =
					(await update(record.claimId, (latest) => {
						const previous = latest.sideStoreImport ?? progress;
						return {
							sideStoreImport: {
								completedStoreNames: [...previous.completedStoreNames, PEER_TASK_SCRATCH_DIR_MATERIAL_LABEL],
								notices: [...previous.notices, ...scratchNotices],
								completedAtEpochMs: null,
							},
						};
					})) ?? current;
			}
		}
		// Done 只读归档结案历史导入：消费胶囊附带的 task_closure_history，脱敏并重绑 taskIdentity 到本机新卡身份。
		{
			const progress = current.sideStoreImport ?? { completedStoreNames: [], notices: [], completedAtEpochMs: null };
			if (!progress.completedStoreNames.includes(TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL)) {
				const closureHistoryBlob = record.manifest.blobs.find(
					(candidate) =>
						candidate.kind === "side_store_snapshot" && candidate.label === TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
				);
				const closureNotices: PeerTaskReleaseNotice[] = [];
				if (closureHistoryBlob && record.targetTaskIncarnationCreatedAtEpochMs !== null) {
					try {
						const parsedPayload = JSON.parse(
							(await readPeerTaskClaimMaterialBlob(record.claimId, closureHistoryBlob.sha256)).toString("utf8"),
						) as { records?: unknown[] };
						const rawRecords = Array.isArray(parsedPayload?.records) ? parsedPayload.records : [];
						for (const rawEntry of rawRecords) {
							const parsedEntry = taskClosureRecordSchema.safeParse(rawEntry);
							if (!parsedEntry.success) continue;
							const rebound = {
								...sanitizeTaskClosureRecordForPortableArchive(parsedEntry.data),
								taskIdentity: {
									workspaceId: record.target.workspaceId,
									taskId: record.reservedTargetTaskId,
									taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
								},
							};
							await writeTaskClosureHistoryRecord(rebound);
						}
					} catch (error) {
						closureNotices.push({
							code: "task_closure_history_not_imported",
							sideStoreName: TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL,
							message: `结案历史没能完整导入本机：${error instanceof Error ? error.message : String(error)}`,
						});
					}
				}
				current =
					(await update(record.claimId, (latest) => {
						const previous = latest.sideStoreImport ?? progress;
						return {
							sideStoreImport: {
								completedStoreNames: [...previous.completedStoreNames, TASK_CLOSURE_HISTORY_SNAPSHOT_LABEL],
								notices: [...previous.notices, ...closureNotices],
								completedAtEpochMs: null,
							},
						};
					})) ?? current;
			}
		}
		return (
			(await update(record.claimId, (latest) => ({
				sideStoreImport: {
					completedStoreNames: latest.sideStoreImport?.completedStoreNames ?? [],
					notices: latest.sideStoreImport?.notices ?? [],
					completedAtEpochMs: now(),
				},
			}))) ?? current
		);
	};

	const activate = async (record: PeerTaskClaimRecord) => {
		if (record.targetTaskIncarnationCreatedAtEpochMs === null) throw new Error("认领记录缺少本机卡的代次。");
		const board = await loadWorkspaceBoardById(record.target.workspaceId);
		const card = board.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === record.reservedTargetTaskId);
		const transfer = card?.taskPeerInstanceOwnershipTransfer;
		const cardIsOurs =
			card?.createdAt === record.targetTaskIncarnationCreatedAtEpochMs &&
			transfer?.role === "claimed_from_peer_instance" &&
			transfer.claimId === record.claimId;
		if (!cardIsOurs) {
			// 来源已经迁出（执行归属已在本机），本机却找不到这张卡：不宣布激活成功，材料保留在本机，也不让来源清理它的副本。
			await update(record.claimId, () => ({
				phase: "active",
				sourceObservedPhase: "released",
				activatedAtEpochMs: now(),
				outcome: {
					code: "activated",
					message:
						"来源已确认迁出，但本机看板上找不到认领来的这张卡；材料保留在本机，来源上的副本也不清理，需要人工处理。",
				},
				lastError: null,
				custodianRuntimeProcessInstanceId: null,
			}));
			deps.warn(`[peer-task-claim] 来源已迁出，本机却找不到认领来的卡 claim=${record.claimId}`);
			broadcastTarget(record);
			return;
		}
		const withSessions = await importSideStoresBeforeActivation(await importSessionsBeforeActivation(record));
		if (transfer.phase !== "active")
			await writeTaskCardPeerInstanceOwnershipTransfer({
				workspaceId: record.target.workspaceId,
				workspacePath: record.target.workspacePath,
				taskId: record.reservedTargetTaskId,
				taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
				expectedClaimIdBeforeWrite: record.claimId,
				nextTransfer: transferOf(withSessions, "active"),
				intent: intentFor("peer_instance_task_claim_activated"),
			});
		const activated = await update(record.claimId, () => ({
			phase: "active",
			sourceObservedPhase: "released",
			activatedAtEpochMs: now(),
			outcome: { code: "activated", message: "来源已确认迁出，任务已在本机激活。" },
			lastError: null,
		}));
		broadcastTarget(record);
		await removePeerTaskClaimMaterial(record.claimId).catch(() => undefined);
		if (activated) await settleCreationOriginImport(activated).catch(() => undefined);
		// 来源上两端都已认领到本机的断言型关系：后台重建，不阻塞激活与确认。
		if (activated)
			void sourceAssertedRelationImporter.schedule(activated.sourcePeerInstance.persistentKanbanInstanceId);
		if (activated) await acknowledgeSource(activated);
	};

	// 确认只在本机确实有这张已激活的认领卡时才发：确认之后来源会清理材料副本（bundle、快照），本机找不到卡时那份副本
	// 是恢复的唯一依据，不能让来源删掉（激活或对账时写卡失败、之后又被启动恢复补发的，都在这里拦住）。
	const isClaimedTargetCardActiveOnBoard = async (record: PeerTaskClaimRecord) => {
		const board = await loadWorkspaceBoardById(record.target.workspaceId).catch(() => null);
		const card = board?.columns
			.flatMap((column) => column.cards)
			.find((candidate) => candidate.id === record.reservedTargetTaskId);
		const transfer = card?.taskPeerInstanceOwnershipTransfer;
		return (
			card?.createdAt === record.targetTaskIncarnationCreatedAtEpochMs &&
			transfer?.role === "claimed_from_peer_instance" &&
			transfer.claimId === record.claimId &&
			transfer.phase === "active"
		);
	};

	const acknowledgeSource = async (record: PeerTaskClaimRecord) => {
		try {
			if (!(await isClaimedTargetCardActiveOnBoard(record))) {
				deps.warn(
					`[peer-task-claim] 本机没有已激活的认领卡，不向来源确认（来源保留材料副本）claim=${record.claimId}`,
				);
				return;
			}
			const client = await sourceClientOf(record);
			await client.taskPeerRelease.acknowledge.mutate({ claimId: record.claimId });
			await update(record.claimId, () => ({ sourceAcknowledgedAtEpochMs: now() }));
		} catch (error) {
			// 只是让来源可以清理材料副本；下次启动恢复时再试。
			deps.warn(`[peer-task-claim] 向来源确认激活失败 claim=${record.claimId} ${String(error)}`);
		}
	};

	const observeSourceStatus = (status: PeerTaskReleaseStatus | undefined) => status ?? null;

	// 向来源提交回读证据（认领作业的 commit_sent 与复制之后的对账共用）。来源在锁内核对证据，并重算自己的工作树与附属存储，
	// 确认冻结之后没被改动（I2）；同一份证据重发得到同样的结果。
	const sendCommitToSource = async (
		record: PeerTaskClaimRecord,
		requestTimeoutMs?: number,
	): Promise<PeerTaskReleaseCommitResponse> => {
		if (!record.readbackEvidence || record.targetTaskIncarnationCreatedAtEpochMs === null)
			throw new Error("认领记录缺少回读证据。");
		const client = await sourceClientOf(record, requestTimeoutMs);
		return await client.taskPeerRelease.commit.mutate({
			claimId: record.claimId,
			readbackEvidence: record.readbackEvidence,
			claimedTaskOnPeerInstance: {
				workspaceId: record.target.workspaceId,
				taskId: record.reservedTargetTaskId,
				taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
			},
		});
	};

	// ── 复制之后与来源的对账 ─────────────────────────────────────────────────────────
	// 复制只在本机已物化（来源已冻结：来源卡被围栏、会话已停，本机有完整材料与回读证据）之后才允许。复制之后本机卡照常
	// 执行，作业在后台继续查来源，重连时按来源的状态收口，不让两边无声地各走各的：
	// - 来源仍冻结：补发 commit。来源在锁内确认冻结之后没被改动才写 released，本机卡随即转为正常认领（这就是用户本来
	//   要的认领；本机卡的工作树与会话不动，来源核对的只是它自己的那一份）。
	// - 来源已经 released（commit 在复制之前就生效了，只是应答丢了）：同样转为正常认领。
	// - 来源已中止（所属用户取消、租约过期、撤销 grant、冻结之后改过）或拒绝补发的 commit：标记分叉，两边各自可能有新工作。
	// - 来源找不到这次认领（连续几次）、拒绝访问、配对已删除，或本机这张卡已删除、再次迁走：停止对账。
	// - 来源不可达：继续等，按退避查（查询本身为来源续租）。
	// 每一轮的结果是下一轮的延迟；null 表示对账已收口。任何错误都在这里处理完，不落到认领作业的错误处理（那里会丢弃物化）。

	const nextCopyReconciliationDelay = (claimId: string) => {
		const previous = copyReconciliationDelayByClaimId.get(claimId);
		const delayMs =
			previous === undefined
				? copyReconciliationInitialDelayMs
				: Math.min(previous * 2, copyReconciliationMaximumDelayMs);
		copyReconciliationDelayByClaimId.set(claimId, delayMs);
		return delayMs;
	};

	const forgetCopyReconciliationProgress = (claimId: string) => {
		copyReconciliationDelayByClaimId.delete(claimId);
		copyReconciliationCommitFailuresByClaimId.delete(claimId);
	};

	const updateCopyReconciliation = async (
		claimId: string,
		patch: (current: PeerTaskClaimCopyReconciliation) => Partial<PeerTaskClaimCopyReconciliation>,
		recordPatch: Partial<PeerTaskClaimRecord> = {},
	) =>
		await update(claimId, (latest) =>
			latest.copyReconciliation
				? {
						...recordPatch,
						copyReconciliation: { ...latest.copyReconciliation, ...patch(latest.copyReconciliation) },
					}
				: recordPatch,
		);

	const keepWatchingSource = async (
		record: PeerTaskClaimRecord,
		observation: {
			lastObservedSourcePhase: PeerTaskClaimCopyReconciliation["lastObservedSourcePhase"];
			message: string | null;
			consecutiveNotFoundCount?: number;
		},
		delayMs = nextCopyReconciliationDelay(record.claimId),
	): Promise<number> => {
		await updateCopyReconciliation(record.claimId, () => ({
			lastCheckedAtEpochMs: now(),
			nextCheckAtEpochMs: now() + delayMs,
			consecutiveNotFoundCount: observation.consecutiveNotFoundCount ?? 0,
			lastObservedSourcePhase: observation.lastObservedSourcePhase,
			message: observation.message,
		}));
		return delayMs;
	};

	// 分叉或停止：记录与卡片都写上（卡片只在仍是这次复制时写；写不上只告警，记录照样收口）。
	const settleCopyReconciliation = async (
		record: PeerTaskClaimRecord,
		state: "diverged" | "stopped",
		message: string,
		options: { sourceAbortReason?: string | null; writeCard: boolean },
	): Promise<null> => {
		if (options.writeCard && record.targetTaskIncarnationCreatedAtEpochMs !== null)
			await writeTaskCardPeerInstanceOwnershipTransfer({
				workspaceId: record.target.workspaceId,
				workspacePath: record.target.workspacePath,
				taskId: record.reservedTargetTaskId,
				taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
				expectedClaimIdBeforeWrite: record.claimId,
				expectedRoleBeforeWrite: "copied_from_peer_instance_without_release_evidence",
				nextTransfer: copiedTransferOf(record, {
					state,
					changedAtEpochMs: now(),
					message,
					sourceAbortReason: options.sourceAbortReason ?? null,
				}),
				intent: intentFor("peer_instance_task_claim_copy_reconciliation_settled"),
			}).catch((error: unknown) =>
				deps.warn(`[peer-task-claim] 对账结果没能写到本机卡上 claim=${record.claimId} ${String(error)}`),
			);
		await updateCopyReconciliation(
			record.claimId,
			() => ({ state, lastCheckedAtEpochMs: now(), nextCheckAtEpochMs: null, message, settledAtEpochMs: now() }),
			{ custodianRuntimeProcessInstanceId: null },
		);
		forgetCopyReconciliationProgress(record.claimId);
		broadcastTarget(record);
		return null;
	};

	// 来源确认迁出：复制卡转为正常认领。会话与附属存储在复制时已经导入，创始来源导入事件也已按同一幂等键写过。
	// 卡已经是转好的认领卡（上次写卡之后、记录收口之前进程退出）时不再写卡，只把记录收口。
	const upgradeCopiedClaimAfterSourceRelease = async (record: PeerTaskClaimRecord): Promise<null> => {
		let cardMessage: string | null = null;
		if (record.targetTaskIncarnationCreatedAtEpochMs === null) cardMessage = "认领记录缺少本机卡的代次，卡上没改动。";
		else if (!(await isClaimedTargetCardActiveOnBoard(record)))
			try {
				await writeTaskCardPeerInstanceOwnershipTransfer({
					workspaceId: record.target.workspaceId,
					workspacePath: record.target.workspacePath,
					taskId: record.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
					expectedClaimIdBeforeWrite: record.claimId,
					expectedRoleBeforeWrite: "copied_from_peer_instance_without_release_evidence",
					nextTransfer: transferOf(record, "active"),
					intent: intentFor("peer_instance_task_claim_reconciled_after_copy"),
				});
			} catch (error) {
				// 来源已经迁出，执行归属在本机：卡写不上只如实记下，不回头；也不向来源确认（来源保留材料副本，供人工处理）。
				cardMessage = `来源已确认迁出，但本机这张卡已删除或在对账期间被改动，卡上没改成正常认领，需要人工处理：${error instanceof Error ? error.message : String(error)}`;
				deps.warn(`[peer-task-claim] ${cardMessage} claim=${record.claimId}`);
			}
		const upgraded = await updateCopyReconciliation(
			record.claimId,
			() => ({
				state: "upgraded_to_claim",
				lastCheckedAtEpochMs: now(),
				nextCheckAtEpochMs: null,
				lastObservedSourcePhase: "released",
				message: cardMessage,
				settledAtEpochMs: now(),
			}),
			{
				phase: "active",
				sourceObservedPhase: "released",
				activatedAtEpochMs: now(),
				outcome: {
					code: "reconciled_after_copy",
					message: cardMessage ?? "与来源重连后确认来源已迁出：复制出来的卡转为正常认领。",
				},
				lastError: null,
				custodianRuntimeProcessInstanceId: null,
			},
		);
		forgetCopyReconciliationProgress(record.claimId);
		broadcastTarget(record);
		// 确认只是让来源可以清理材料副本：不等它，没确认上的由启动恢复再发（卡不在时不发，见 acknowledgeSource）。
		if (upgraded) void acknowledgeSource(upgraded);
		if (upgraded)
			void sourceAssertedRelationImporter.schedule(upgraded.sourcePeerInstance.persistentKanbanInstanceId);
		// 如果本机卡在升级为正式认领前就已经进入 Done 或被永久删除，随即追补 B→A 墓碑终态同步（D3）。
		if (upgraded && upgraded.targetTaskIncarnationCreatedAtEpochMs !== null) {
			const boardAfterUpgrade = await loadWorkspaceBoardById(upgraded.target.workspaceId).catch(() => null);
			if (boardAfterUpgrade) {
				let foundColumn: RuntimeBoardColumnId | null = null;
				let foundCard: RuntimeBoardCard | null = null;
				for (const column of boardAfterUpgrade.columns) {
					const matched = column.cards.find(
						(candidate) =>
							candidate.id === upgraded.reservedTargetTaskId &&
							candidate.createdAt === upgraded.targetTaskIncarnationCreatedAtEpochMs,
					);
					if (matched) {
						foundColumn = column.id;
						foundCard = matched;
						break;
					}
				}
				if (foundColumn === "trash" && foundCard) {
					void notifyClaimedTaskReachedTerminalState({
						workspaceId: upgraded.target.workspaceId,
						taskId: upgraded.reservedTargetTaskId,
						taskIncarnationCreatedAtEpochMs: upgraded.targetTaskIncarnationCreatedAtEpochMs,
						terminalKind: "done",
						closureOutcome: foundCard.taskClosureSummary?.details.outcome ?? null,
						closureReason: foundCard.taskClosureSummary?.details.reason ?? null,
						closedAtEpochMs: foundCard.taskClosureSummary?.recordedAtEpochMs ?? now(),
					}).catch(() => undefined);
				} else if (!foundCard) {
					void notifyClaimedTaskReachedTerminalState({
						workspaceId: upgraded.target.workspaceId,
						taskId: upgraded.reservedTargetTaskId,
						taskIncarnationCreatedAtEpochMs: upgraded.targetTaskIncarnationCreatedAtEpochMs,
						terminalKind: "permanently_deleted",
					}).catch(() => undefined);
				}
			}
		}
		return null;
	};

	// 本机这张卡还是不是这次复制出来的、可以接着对账的卡。在 Done 列（已结案）的照样是：在本机做完的任务正该让来源
	// 变成已迁出，不能让来源上的旧卡重新可执行。already_upgraded：上次已把卡转为认领、记录还没收口。
	const inspectCopiedTargetCard = async (
		record: PeerTaskClaimRecord,
	): Promise<"ours" | "already_upgraded" | "missing" | "changed"> => {
		const board = await loadWorkspaceBoardById(record.target.workspaceId);
		const card = board.columns
			.flatMap((column) => column.cards)
			.find(
				(candidate) =>
					candidate.id === record.reservedTargetTaskId &&
					candidate.createdAt === record.targetTaskIncarnationCreatedAtEpochMs,
			);
		if (!card) return "missing";
		const transfer = card.taskPeerInstanceOwnershipTransfer;
		if (transfer?.claimId !== record.claimId) return "changed";
		if (transfer.role === "copied_from_peer_instance_without_release_evidence") return "ours";
		if (transfer.role === "claimed_from_peer_instance" && transfer.phase === "active") return "already_upgraded";
		return "changed";
	};

	// 本机复制卡已从看板上删除：多半是不要这份副本、回来源上继续。请来源解除围栏（取消不到也无妨，不再续租后
	// 来源的租约到期会自动解除）；来源恰好已经迁出的，记为转认领但需要人工处理（卡不在，不向来源确认）。
	const stopReconciliationBecauseCopyIsGone = async (record: PeerTaskClaimRecord) => {
		let cancelled: PeerTaskReleaseCancelResponse | null = null;
		try {
			const client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
			cancelled = await client.taskPeerRelease.cancel.mutate({ claimId: record.claimId });
		} catch {
			cancelled = null;
		}
		if (cancelled?.outcome === "already_released") return await upgradeCopiedClaimAfterSourceRelease(record);
		return await settleCopyReconciliation(
			record,
			"stopped",
			cancelled?.outcome === "aborted"
				? "本机复制卡已删除，已请来源解除围栏，来源上的卡可以继续执行。"
				: "本机复制卡已删除，停止对账；来源的租约到期后会自动解除围栏。",
			{ writeCard: false },
		);
	};

	// 对账开头（以及补发 commit 之前在锁内再一次）看本机卡：不是这次复制的卡了就收口；settled 为 false 时可以继续。
	const settleUnlessCopiedTargetCardIsStillOurs = async (
		record: PeerTaskClaimRecord,
	): Promise<{ settled: true; nextDelayMs: number | null } | { settled: false }> => {
		const card = await inspectCopiedTargetCard(record);
		if (card === "ours") return { settled: false };
		if (card === "already_upgraded")
			return { settled: true, nextDelayMs: await upgradeCopiedClaimAfterSourceRelease(record) };
		if (card === "missing") return { settled: true, nextDelayMs: await stopReconciliationBecauseCopyIsGone(record) };
		return {
			settled: true,
			nextDelayMs: await settleCopyReconciliation(
				record,
				"stopped",
				"本机这张卡已被再次迁走或被别的认领改动，停止对账；来源的租约到期后会自动解除围栏。",
				{ writeCard: false },
			),
		};
	};

	const observeSourceCannotFindCopiedClaim = async (record: PeerTaskClaimRecord, sourceMessage: string | null) => {
		const count = (record.copyReconciliation?.consecutiveNotFoundCount ?? 0) + 1;
		if (count >= COPY_RECONCILIATION_NOT_FOUND_LIMIT) {
			await updateCopyReconciliation(record.claimId, () => ({ consecutiveNotFoundCount: count }));
			return await settleCopyReconciliation(
				record,
				"stopped",
				`来源连续 ${count} 次找不到这次认领（来源的数据可能已丢失，或已经换了实例），停止对账；两边的卡各自独立。`,
				{ writeCard: true },
			);
		}
		return await keepWatchingSource(record, {
			lastObservedSourcePhase: "unknown",
			message: `来源暂时找不到这次认领${sourceMessage ? `（${sourceMessage}）` : ""}，稍后再查。`,
			consecutiveNotFoundCount: count,
		});
	};

	const handleCopyReconciliationRequestFailure = async (
		record: PeerTaskClaimRecord,
		error: unknown,
		during: "status" | "commit",
	): Promise<number | null> => {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof PeerTaskClaimSourceAccessRevokedError)
			return await settleCopyReconciliation(record, "stopped", `无法再对账：${message}`, { writeCard: true });
		const classification = classifyPeerKanbanInstanceIngressRequestFailure(error);
		if (classification.kind === "access_denied")
			return await settleCopyReconciliation(
				record,
				"stopped",
				"来源拒绝访问，无法再对账（来源撤销授权时会同时中止迁出，两边的卡多半已各自独立）。",
				{ writeCard: true },
			);
		const httpCode =
			typeof error === "object" && error !== null && "data" in error
				? (error as { data?: { code?: unknown } | null }).data?.code
				: undefined;
		if (httpCode === "FORBIDDEN") {
			if (during === "status")
				return await settleCopyReconciliation(record, "stopped", `来源不再允许本机读取迁出状态：${message}`, {
					writeCard: true,
				});
			// 降到只读：提交不了。这一段时间不再续租，来源的冻结随租约到期解除；之后再查，届时多半已中止（分叉）。
			return await keepWatchingSource(
				record,
				{
					lastObservedSourcePhase: "frozen",
					message: `来源降低了访问档位（补发 commit 需要 operate）：${message}。等来源的租约到期后再查。`,
				},
				COMMIT_FORBIDDEN_RECONCILIATION_DELAY_MS,
			);
		}
		if (classification.kind === "unreachable")
			return await keepWatchingSource(record, {
				lastObservedSourcePhase: "unreachable",
				message: classification.message,
			});
		// 来源按请求报错：查询失败照样等；补发 commit 连续报错到上限就停下，不再续租，让来源的冻结随租约到期解除。
		if (during === "commit") {
			const failures = (copyReconciliationCommitFailuresByClaimId.get(record.claimId) ?? 0) + 1;
			copyReconciliationCommitFailuresByClaimId.set(record.claimId, failures);
			if (failures >= COPY_RECONCILIATION_COMMIT_FAILURE_LIMIT)
				return await settleCopyReconciliation(
					record,
					"stopped",
					`补发 commit 连续 ${failures} 次被来源报错（${message}），停止对账；来源的租约到期后会自动解除围栏。`,
					{ writeCard: true },
				);
		}
		return await keepWatchingSource(record, { lastObservedSourcePhase: "unknown", message });
	};

	// 来源仍冻结：持有本机这张卡的 closure 锁补发 commit。锁挡住结案、再次迁出与删除；锁内再确认一次卡仍是这次复制，
	// 来源确认迁出后在锁内把卡转为认领。锁只覆盖这一次请求，其余结果（中止、被拒后的取消）放到锁外处理。
	const commitCopiedClaimWhileSourceFrozen = async (record: PeerTaskClaimRecord): Promise<number | null> => {
		const locked = await withTaskClosureLifecycleLocks(
			record.target.workspaceId,
			[record.reservedTargetTaskId],
			async (): Promise<
				{ settled: true; nextDelayMs: number | null } | { response: PeerTaskReleaseCommitResponse }
			> => {
				const card = await settleUnlessCopiedTargetCardIsStillOurs(record);
				if (card.settled) return card;
				let response: PeerTaskReleaseCommitResponse;
				try {
					response = await sendCommitToSource(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
				} catch (error) {
					return {
						settled: true,
						nextDelayMs: await handleCopyReconciliationRequestFailure(record, error, "commit"),
					};
				}
				if (response.outcome === "released")
					return { settled: true, nextDelayMs: await upgradeCopiedClaimAfterSourceRelease(record) };
				return { response };
			},
		);
		if ("settled" in locked) return locked.nextDelayMs;
		const response = locked.response;
		if (response.outcome === "aborted")
			return await settleCopyReconciliation(
				record,
				"diverged",
				`来源中止了迁出：${response.message ?? "冻结之后来源上改过这张卡"}。两边的卡各自可能有新工作，已分叉。`,
				{
					sourceAbortReason: response.status.found ? response.status.abortReason : null,
					writeCard: true,
				},
			);
		if (!response.status.found) return await observeSourceCannotFindCopiedClaim(record, response.message);
		// 被拒（例如回读证据与冻结清单不符）：这份复制转不成认领。请来源中止迁出、解除围栏，两边各自独立。
		try {
			const client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
			const cancelled = await client.taskPeerRelease.cancel.mutate({ claimId: record.claimId });
			if (cancelled.outcome === "already_released") return await upgradeCopiedClaimAfterSourceRelease(record);
			if (cancelled.outcome === "not_found")
				return await observeSourceCannotFindCopiedClaim(record, response.message);
		} catch (error) {
			return await handleCopyReconciliationRequestFailure(record, error, "commit");
		}
		return await settleCopyReconciliation(
			record,
			"diverged",
			`来源拒绝了补发的 commit（${response.message ?? "原因未说明"}），已请来源中止迁出；两边的卡各自独立，已分叉。`,
			{ sourceAbortReason: "cancelled_by_claiming_instance", writeCard: true },
		);
	};

	// 离线冷导入（Task Capsule v1）的重连合龙路径（D1 推荐方案）：
	// 源设备在冷导入时离线，没有产生过原 release 记录；重连后经 reconcileOfflineCapsuleTakeover 核验 A 未修改则自动合龙为 released。
	const reconcileOfflineCapsuleClaimWithSource = async (record: PeerTaskClaimRecord): Promise<number | null> => {
		const context = record.offlineCapsuleReconciliationContext;
		if (!context || record.targetTaskIncarnationCreatedAtEpochMs === null) return null;
		const card = await settleUnlessCopiedTargetCardIsStillOurs(record);
		if (card.settled) return card.nextDelayMs;

		const pairedPeer = await findPairedPeerKanbanInstanceRecordWithAccessToken(
			record.sourcePeerInstance.persistentKanbanInstanceId,
		);
		if (!pairedPeer) {
			return await keepWatchingSource(record, {
				lastObservedSourcePhase: "unreachable",
				message: `来源实例「${record.sourcePeerInstance.displayName}」尚未在本机配对，配对并上线后将自动核验合龙。`,
			});
		}

		let client: TRPCClient<RuntimeAppRouter>;
		try {
			client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
		} catch (error) {
			return await handleCopyReconciliationRequestFailure(record, error, "status");
		}

		// 先核对来源能力位（strict 协议向后兼容：旧版源机不调用新 procedure）。
		try {
			const preview = await client.taskPeerRelease.preview.query({
				taskIds: [record.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			if (preview.offlineCapsuleReconciliationSupported !== true) {
				return await keepWatchingSource(record, {
					lastObservedSourcePhase: "unknown",
					message: "来源实例版本尚未支持离线胶囊自动合龙，待来源升级后自动继续合龙。",
				});
			}
		} catch (error) {
			return await handleCopyReconciliationRequestFailure(record, error, "status");
		}

		const locked = await withTaskClosureLifecycleLocks(
			record.target.workspaceId,
			[record.reservedTargetTaskId],
			async () => {
				const latestCard = await settleUnlessCopiedTargetCardIsStillOurs(record);
				if (latestCard.settled) return latestCard;
				try {
					const response = await client.taskPeerRelease.reconcileOfflineCapsuleTakeover.mutate({
						claimId: record.claimId,
						capsuleId: context.capsuleId,
						sourceTask: record.sourceTask,
						claimedTaskOnPeerInstance: {
							workspaceId: record.target.workspaceId,
							taskId: record.reservedTargetTaskId,
							taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs as number,
						},
						expectedSourceBoardColumnId: context.expectedSourceBoardColumnId,
						expectedSourceCardUpdatedAtEpochMs: context.expectedSourceCardUpdatedAtEpochMs,
						expectedSourceGitTrees: context.expectedSourceGitTrees,
						...(Object.keys(context.expectedSourceSideStoreFingerprints).length > 0
							? { expectedSourceSideStoreFingerprints: context.expectedSourceSideStoreFingerprints }
							: {}),
					});
					if (response.outcome === "released") {
						return { settled: true as const, nextDelayMs: await upgradeCopiedClaimAfterSourceRelease(record) };
					}
					return { response };
				} catch (error) {
					return {
						settled: true as const,
						nextDelayMs: await handleCopyReconciliationRequestFailure(record, error, "commit"),
					};
				}
			},
		);
		if ("settled" in locked) return locked.nextDelayMs;
		const { response } = locked;
		if (response.outcome === "diverged") {
			return await settleCopyReconciliation(
				record,
				"diverged",
				response.message ?? "来源任务自离线胶囊捕获后已被修改，两边各自独立，已标出分叉。",
				{ sourceAbortReason: response.divergenceReason ?? "offline_capsule_source_diverged", writeCard: true },
			);
		}
		if (response.outcome === "not_found") {
			return await observeSourceCannotFindCopiedClaim(record, response.message);
		}
		return await keepWatchingSource(record, {
			lastObservedSourcePhase: "unknown",
			message: response.message ?? "来源当前拒绝离线合龙，稍后再试。",
		});
	};

	const reconcileCopiedClaimWithSource = async (record: PeerTaskClaimRecord): Promise<number | null> => {
		if (!isPeerTaskClaimRecordAwaitingCopyReconciliation(record)) return null;
		if (record.offlineCapsuleReconciliationContext) {
			try {
				return await reconcileOfflineCapsuleClaimWithSource(record);
			} catch (error) {
				deps.warn(`[peer-task-claim] 离线胶囊对账失败 claim=${record.claimId} ${String(error)}`);
				return nextCopyReconciliationDelay(record.claimId);
			}
		}
		try {
			const card = await settleUnlessCopiedTargetCardIsStillOurs(record);
			if (card.settled) return card.nextDelayMs;
			let status: PeerTaskReleaseStatus | undefined;
			try {
				const client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
				status = (await client.taskPeerRelease.getStatus.query({ claimIds: [record.claimId] })).releases[0];
			} catch (error) {
				return await handleCopyReconciliationRequestFailure(record, error, "status");
			}
			if (!status?.found) return await observeSourceCannotFindCopiedClaim(record, null);
			if (status.phase === "released") return await upgradeCopiedClaimAfterSourceRelease(record);
			if (status.phase === "aborted")
				return await settleCopyReconciliation(
					record,
					"diverged",
					`来源已中止迁出：${status.abortMessage ?? "原因未说明"}。两边的卡各自可能有新工作，已分叉。`,
					{ sourceAbortReason: status.abortReason, writeCard: true },
				);
			if (status.phase === "frozen") return await commitCopiedClaimWhileSourceFrozen(record);
			// requested：复制只在来源冻结之后才允许，不该出现；照样等下一轮。
			return await keepWatchingSource(record, {
				lastObservedSourcePhase: status.phase,
				message: "来源报告还没冻结完，稍后再查。",
			});
		} catch (error) {
			// 本机读写失败（看板、记录）：下一轮再来，不收口。
			deps.warn(`[peer-task-claim] 复制之后的对账失败 claim=${record.claimId} ${String(error)}`);
			return nextCopyReconciliationDelay(record.claimId);
		}
	};

	type StepResult = "continue" | "wait" | "retry" | "stop";

	// commit 已发出、来源却找不到这次认领（例如应答丢失后重新配对、来源记录丢失）：保持待接续，按退避继续对账。
	// 来源在新 grant 下能按同一来访实例找回旧记录（见迁出服务的对账定位），重新配对后这里会自然走到 released。
	const holdCommitOutcomeUnknown = async (record: PeerTaskClaimRecord, sourceMessage: string | null) => {
		await update(record.claimId, () => ({
			sourceObservedPhase: "unknown",
			lastError: {
				message: `来源找不到这次认领，无法确认是否已迁出；本机的物化保留不动、继续对账${sourceMessage ? `（来源：${sourceMessage}）` : ""}。来源永久不可用时可以「复制为独立新任务」。`,
				atEpochMs: now(),
				retrying: true,
			},
		}));
		return "retry" as const;
	};

	/**
	 * 离线冷导入在把目标卡写入 copied_as_independent_task 之后、把认领记录更新为 copied_as_independent_task 之前若崩溃，
	 * 目标卡已是有效独立副本（不能被回滚删掉，也不得把认领记录标为 discarded 导致重试建第二张卡）。
	 * 该自愈助手核对看板上是否已存在同 claimId 且已落成 copied_as_independent_task / active 的目标卡，
	 * 若存在则把认领记录原子晋升回对应终态并恢复后台合龙调度。
	 */
	const healInterruptedOfflineCapsuleFinalizationIfCardAlreadyCopied = async (
		record: PeerTaskClaimRecord,
	): Promise<PeerTaskClaimRecord | null> => {
		if (
			record.offlineCapsuleReconciliationContext === null ||
			record.phase === "copied_as_independent_task" ||
			record.phase === "active"
		) {
			return null;
		}
		const board = await loadWorkspaceBoardById(record.target.workspaceId).catch(() => null);
		if (!board) return null;
		const existingCard = board.columns
			.flatMap((column) => column.cards)
			.find((card) => {
				if (card.id !== record.reservedTargetTaskId) return false;
				const transfer = card.taskPeerInstanceOwnershipTransfer;
				if (!transfer || transfer.claimId !== record.claimId) return false;
				return (
					transfer.role === "copied_from_peer_instance_without_release_evidence" ||
					(transfer.role === "claimed_from_peer_instance" && transfer.phase === "active")
				);
			});
		const cardTransfer = existingCard?.taskPeerInstanceOwnershipTransfer;
		if (
			!existingCard ||
			!cardTransfer ||
			(cardTransfer.role !== "copied_from_peer_instance_without_release_evidence" &&
				!(cardTransfer.role === "claimed_from_peer_instance" && cardTransfer.phase === "active"))
		) {
			return null;
		}
		const isAlreadyActive = cardTransfer.role === "claimed_from_peer_instance" && cardTransfer.phase === "active";
		const sourceReconciliation =
			cardTransfer.role === "copied_from_peer_instance_without_release_evidence"
				? (cardTransfer.sourceReconciliation ?? null)
				: null;
		const shouldWatchSource = !isAlreadyActive && sourceReconciliation?.state === "watching";
		const reconciliationState = sourceReconciliation?.state ?? "stopped";
		const reconciliationMessage =
			sourceReconciliation?.message ?? "离线胶囊冷导入已在前一次运行中落盘，已自动补全收口状态。";
		const firstCheckDelayMs = shouldWatchSource ? nextCopyReconciliationDelay(record.claimId) : null;
		const mergedNotices: PeerTaskReleaseNotice[] = [
			...record.notices,
			...(record.sessionImport?.notices ?? []),
			...(record.sideStoreImport?.notices ?? []),
		];
		const nextPhase = isAlreadyActive ? "active" : "copied_as_independent_task";
		const finalized =
			(await update(record.claimId, () => ({
				phase: nextPhase,
				targetTaskIncarnationCreatedAtEpochMs:
					record.targetTaskIncarnationCreatedAtEpochMs ?? existingCard.createdAt,
				notices: mergedNotices,
				outcome: {
					code: nextPhase === "active" ? "activated" : "copied_without_source_release_evidence",
					message: reconciliationMessage,
				},
				lastError: null,
				custodianRuntimeProcessInstanceId: null,
				...(nextPhase === "copied_as_independent_task"
					? {
							copyReconciliation: {
								state: reconciliationState,
								startedAtEpochMs: record.copyReconciliation?.startedAtEpochMs ?? now(),
								lastCheckedAtEpochMs: record.copyReconciliation?.lastCheckedAtEpochMs ?? null,
								nextCheckAtEpochMs: firstCheckDelayMs !== null ? now() + firstCheckDelayMs : null,
								consecutiveNotFoundCount: record.copyReconciliation?.consecutiveNotFoundCount ?? 0,
								lastObservedSourcePhase: record.copyReconciliation?.lastObservedSourcePhase ?? "unknown",
								message: reconciliationMessage,
								settledAtEpochMs: shouldWatchSource ? null : now(),
								stopRequest: record.copyReconciliation?.stopRequest ?? null,
							},
						}
					: {}),
			}))) ?? record;
		await removePeerTaskClaimMaterial(record.claimId).catch(() => undefined);
		if (finalized.sourceTaskCreationOrigin?.readState === "read") {
			await recordCreationOriginImport(finalized).catch(() => undefined);
		}
		if (firstCheckDelayMs !== null && isPeerTaskClaimRecordAwaitingCopyReconciliation(finalized)) {
			scheduleJobResume(finalized.claimId, firstCheckDelayMs);
		}
		return finalized;
	};

	const step = async (record: PeerTaskClaimRecord): Promise<StepResult> => {
		if (record.phase === "copied_as_independent_task") {
			// 复制之后的对账：每次只查一轮，下一轮按退避另排定时器（不在作业循环里长时间睡眠，关闭时能立即收尾）。
			const nextDelayMs = await reconcileCopiedClaimWithSource(record);
			if (nextDelayMs !== null) scheduleJobResume(record.claimId, nextDelayMs);
			return "stop";
		}
		if (record.copyAsIndependentTaskRequest) {
			await completeCopyAsIndependentTask(record);
			return "stop";
		}
		// 离线胶囊冷导入记录绝不走在线认领状态机（源机原本即处于断连/未配对态）：
		// 若上次冷导入已在写卡解围栏后、写记录前中断，先晋升记录避免丢卡与重试建双卡；
		// 否则安全回滚清理半成品以便幂等重试。
		if (
			record.offlineCapsuleReconciliationContext !== null &&
			record.phase !== "active" &&
			record.phase !== "discarded" &&
			record.phase !== "failed"
		) {
			const healed = await healInterruptedOfflineCapsuleFinalizationIfCardAlreadyCopied(record);
			if (healed) {
				return "stop";
			}
			await settleAsDiscarded(
				record,
				"materialization_failed",
				"离线胶囊冷导入在前一次运行中中断，已自动回滚半成品；可重新执行冷导入。",
			);
			return "stop";
		}
		switch (record.phase) {
			case "preparing": {
				const client = await sourceClientOf(record);
				const haves = await listTargetRepositoryHaveCommits(record.target.workspacePath);
				const response = await client.taskPeerRelease.request.mutate({
					items: [
						{
							claimId: record.claimId,
							sourceTask: record.sourceTask,
							busyStrategy: record.busyStrategy,
							// 只在来源预检声明支持时才会是 card_only / done_read_only_archive；旧版来源不认识此字段，完整迁移时不带。
							...(record.transferMode === "card_only" || record.transferMode === "done_read_only_archive"
								? { transferMode: record.transferMode }
								: {}),
							// 同样只在来源预检声明支持时才会有。
							...(record.batchId ? { batchId: record.batchId } : {}),
							...(record.sourceSupportsCompressedPortableArchive
								? {
										acceptedPortableArchiveEncodings: supportedPortableArchiveCompressionEncodings(),
										sharedNativeConversationArchiveSupported: true,
									}
								: {}),
						},
					],
					prerequisiteHaveCommits: haves,
				});
				const outcome = response.results[0];
				if (!outcome) throw new Error("来源没有返回受理结果。");
				if (outcome.outcome === "rejected") {
					await update(record.claimId, () => ({
						phase: "failed",
						outcome: { code: "rejected_by_source", message: outcome.message },
						rejectionBlockers: outcome.blockers,
						custodianRuntimeProcessInstanceId: null,
					}));
					return "stop";
				}
				await update(record.claimId, () => ({
					phase: "awaiting_source_freeze",
					sourceObservedPhase: outcome.status.found ? outcome.status.phase : "unknown",
				}));
				return "continue";
			}
			case "awaiting_source_freeze": {
				const status = observeSourceStatus(await readSourceReleaseStatusBatched(record));
				if (!status?.found) {
					await update(record.claimId, () => ({
						sourceObservedPhase: "unknown",
						lastError: { message: "来源暂时找不到这次认领，保持待接续。", atEpochMs: now(), retrying: true },
					}));
					return "wait";
				}
				if (status.phase === "aborted") {
					await settleAsDiscarded(record, "source_aborted", status.abortMessage ?? "来源中止了迁出。");
					return "stop";
				}
				if (status.phase === "requested") {
					await update(record.claimId, () => ({
						sourceObservedPhase: "requested",
						sourceWaitingFor: status.waitingFor,
					}));
					return "wait";
				}
				if (status.phase === "released" || !status.manifest || !status.manifestSha256)
					throw new Error("来源报告的状态与认领进度不符。");
				if (computePeerTaskReleaseManifestSha256(status.manifest) !== status.manifestSha256)
					throw new PeerTaskClaimMaterializationError("来源给出的材料清单与摘要不符。");
				const withManifest =
					(await update(record.claimId, () => ({
						sourceObservedPhase: "frozen",
						sourceWaitingFor: null,
						manifest: status.manifest,
						manifestSha256: status.manifestSha256,
						notices: status.manifest?.notices ?? [],
					}))) ?? record;
				const verified = await withMaterialTransferSlot(() => downloadMaterial(withManifest));
				const sourceTaskCreationOrigin =
					withManifest.sourceTaskCreationOrigin ?? (await readSourceTaskCreationOrigin(withManifest));
				await update(record.claimId, () => ({
					phase: "material_fetched",
					verifiedBlobSha256s: verified,
					sourceTaskCreationOrigin,
					lastError: null,
				}));
				return "continue";
			}
			case "material_fetched": {
				await withMaterialTransferSlot(() => materialize(record));
				materializationAttemptsByClaimId.delete(record.claimId);
				return "continue";
			}
			case "materialized": {
				// commit 之前最后一次确认来源仍授权：作业期间（心跳、别的请求）观察到过撤权，或此刻来源拒绝访问，都按
				// 「commit 之前观察到撤权」丢弃本机物化，不进入 commit_sent（之后再遇撤权就只能保留待接续了）。
				const peerId = record.sourcePeerInstance.persistentKanbanInstanceId;
				if (
					(revocationGenerationByPeerInstanceId.get(peerId) ?? 0) !==
					(revocationGenerationAtJobStartByClaimId.get(record.claimId) ?? 0)
				)
					throw new PeerTaskClaimSourceAccessRevokedError("作业期间观察到来源撤销了访问授权。");
				// 此刻重新问一次（不用缓存）：同时确认来源仍授权。
				const status = await readSourceReleaseStatusBatched(record, { fresh: true });
				if (status?.found && status.phase === "aborted") {
					await settleAsDiscarded(record, "source_aborted", status.abortMessage ?? "来源中止了迁出。");
					return "stop";
				}
				// 先落 commit_sent 再发送：之后不管应答丢没丢，都只能对账，不能当作没发生。
				await update(record.claimId, (current) => ({
					phase: "commit_sent",
					commitFirstSentAtEpochMs: current.commitFirstSentAtEpochMs ?? now(),
				}));
				return "continue";
			}
			case "commit_sent": {
				const response = await sendCommitToSource(record);
				if (response.outcome === "released") {
					await activate(record);
					return "stop";
				}
				if (response.outcome === "aborted") {
					await settleAsDiscarded(record, "source_aborted", response.message ?? "来源中止了迁出。");
					return "stop";
				}
				// 来源找不到这次认领：结果未知（I3）。commit 可能已经生效、只是应答丢了，不能当成中止去删本机物化。
				if (!response.status.found) return await holdCommitOutcomeUnknown(record, response.message);
				// 被拒：A 仍是 frozen（回读证据不符）或还没冻结完。先请 A 取消，确认中止后再清理本机。
				// 客户端到这里才取：上面的确定结果不能因为此刻配对被删、取不到客户端而丢掉。
				const client = await sourceClientOf(record);
				const cancelled = await client.taskPeerRelease.cancel.mutate({ claimId: record.claimId });
				if (cancelled.outcome === "already_released") {
					await activate(record);
					return "stop";
				}
				if (cancelled.outcome === "not_found") return await holdCommitOutcomeUnknown(record, response.message);
				await settleAsDiscarded(record, "materialization_failed", response.message ?? "来源拒绝了回读证据。");
				return "stop";
			}
			default:
				return "stop";
		}
	};

	// 被降档（403，授权还在但档位不够）：用只读的 getStatus 按原 claimId 对账后再决定。
	const reconcileAfterForbidden = async (record: PeerTaskClaimRecord, message: string): Promise<"retry" | "stop"> => {
		let status: PeerTaskReleaseStatus | undefined;
		try {
			const client = await sourceClientOf(record);
			status = (await client.taskPeerRelease.getStatus.query({ claimIds: [record.claimId] })).releases[0];
		} catch {
			return "retry";
		}
		if (status?.found && status.phase === "released") {
			await activate(record);
			return "stop";
		}
		if (status?.found && status.phase === "aborted") {
			await settleAsDiscarded(record, "source_aborted", status.abortMessage ?? "来源中止了迁出。");
			return "stop";
		}
		if (record.phase === "preparing") {
			if (status?.found) {
				await update(record.claimId, () => ({
					phase: "awaiting_source_freeze",
					sourceObservedPhase: status.phase,
				}));
				return "retry";
			}
			await update(record.claimId, () => ({
				phase: "failed",
				outcome: { code: "rejected_by_source", message },
				custodianRuntimeProcessInstanceId: null,
			}));
			return "stop";
		}
		if (record.phase === "commit_sent") {
			// 结果未知，不删本机物化。停下作业（心跳随之停止），来源的租约过期后会自动中止；过一个租约周期再来对账。
			await update(record.claimId, () => ({
				lastError: {
					message: `来源降低了访问档位，提交不了：${message}。本机的物化保留不动，稍后对账。`,
					atEpochMs: now(),
					retrying: true,
				},
				custodianRuntimeProcessInstanceId: null,
			}));
			scheduleJobResume(record.claimId, COMMIT_FORBIDDEN_RECONCILIATION_DELAY_MS);
			return "stop";
		}
		// commit 之前：A 不可能已迁出。丢弃本机物化、停止心跳，A 的租约过期后自动解除围栏。
		await settleAsDiscarded(record, "rejected_by_source", `来源降低了访问档位（认领需要 operate）：${message}`);
		return "stop";
	};

	const handleStepError = async (record: PeerTaskClaimRecord, error: unknown): Promise<"retry" | "stop"> => {
		const message = error instanceof Error ? error.message : String(error);
		const classification = classifyPeerKanbanInstanceIngressRequestFailure(error);
		const revoked = error instanceof PeerTaskClaimSourceAccessRevokedError || classification.kind === "access_denied";
		if (revoked) {
			if (record.phase === "commit_sent") {
				await update(record.claimId, () => ({
					lastError: {
						message:
							"来源已拒绝访问，无法确认是否已迁出；本机的物化保留不动。来源永久不可用时可以「复制为独立新任务」。",
						atEpochMs: now(),
						retrying: false,
					},
					custodianRuntimeProcessInstanceId: null,
				}));
				return "stop";
			}
			await settleAsDiscarded(record, "source_access_revoked_before_commit", `来源拒绝访问：${message}`);
			return "stop";
		}
		const httpCode =
			typeof error === "object" && error !== null && "data" in error
				? (error as { data?: { code?: unknown } | null }).data?.code
				: undefined;
		const isForbidden =
			httpCode === "FORBIDDEN" ||
			(error instanceof PeerKanbanInstanceIngressRejectedRequestError && error.httpStatus === 403);
		if (isForbidden) return await reconcileAfterForbidden(record, message);
		// 确定性的失败（本机物化、bundle 校验、材料不符、来源按请求报错）计入上限；
		// 连不上来源或二进制流传输层瞬态故障（空闲超时、断网、流提前断开、503）不计入上限，按退避续传。
		const deterministic =
			!(error instanceof PeerMaterialBlobTransientTransferError) &&
			(error instanceof PeerTaskClaimMaterializationError ||
				!(error instanceof TRPCClientError) ||
				classification.kind === "peer_reported_error");
		if (deterministic) {
			const attempts = (materializationAttemptsByClaimId.get(record.claimId) ?? 0) + 1;
			materializationAttemptsByClaimId.set(record.claimId, attempts);
			if (attempts >= MATERIALIZATION_ATTEMPT_LIMIT && record.phase !== "commit_sent") {
				try {
					const client = await sourceClientOf(record);
					await client.taskPeerRelease.cancel.mutate({ claimId: record.claimId });
				} catch {
					// 取消不到也无妨：来源的租约过期后会自动中止并解除围栏。
				}
				await settleAsDiscarded(record, "materialization_failed", message);
				return "stop";
			}
		}
		await update(record.claimId, () => ({ lastError: { message, atEpochMs: now(), retrying: true } }));
		return "retry";
	};

	const heartbeatOnce = async (claimId: string) => {
		const record = await readPeerTaskClaimRecord(claimId);
		if (!record || isPeerTaskClaimRecordSettled(record) || record.phase === "preparing") return;
		try {
			// 与同一来源项目的其他进行中认领合并成一次查询（查询本身为它们续租）。
			await readSourceReleaseStatusBatched(record);
		} catch {
			// 心跳失败不影响作业本身；主循环自己会遇到同样的错误并处理。
		}
	};

	const takeCustody = async (claimId: string): Promise<"taken" | "not_needed" | "held_by_another_process"> => {
		const live = await readLiveRuntimeProcessInstanceIds().catch(() => new Set<string>());
		return await mutatePeerTaskClaimRecord(claimId, (current) => {
			if (!current || !peerTaskClaimRecordNeedsJob(current)) return { next: null, result: "not_needed" as const };
			const custodian = current.custodianRuntimeProcessInstanceId;
			if (custodian && custodian !== thisRuntimeProcessInstanceId && live.has(custodian))
				return { next: null, result: "held_by_another_process" as const };
			return {
				next: {
					...current,
					custodianRuntimeProcessInstanceId: thisRuntimeProcessInstanceId,
					updatedAtEpochMs: now(),
				},
				result: "taken" as const,
			};
		});
	};

	const runJob = async (claimId: string) => {
		const custody = await takeCustody(claimId);
		if (custody === "not_needed") return;
		if (custody === "held_by_another_process") {
			// 托管者看起来还活着：可能是共享数据根的另一个进程在跑，也可能是刚崩溃、心跳还在宽限期内。过一会儿再试，
			// 不能只在启动时扫一次就放弃。
			scheduleJobResume(claimId, CUSTODY_RETRY_DELAY_MS);
			return;
		}
		const record = await readPeerTaskClaimRecord(claimId);
		if (record)
			revocationGenerationAtJobStartByClaimId.set(
				claimId,
				revocationGenerationByPeerInstanceId.get(record.sourcePeerInstance.persistentKanbanInstanceId) ?? 0,
			);
		const heartbeat = setInterval(() => void heartbeatOnce(claimId), heartbeatIntervalMs);
		heartbeat.unref?.();
		let backoffMs = 1_000;
		try {
			while (!closed) {
				const outcome = await withClaimMutex(claimId, async () => {
					const record = await readPeerTaskClaimRecord(claimId);
					if (
						!record ||
						!peerTaskClaimRecordNeedsJob(record) ||
						record.custodianRuntimeProcessInstanceId !== thisRuntimeProcessInstanceId
					)
						return "stop" as const;
					try {
						return await step(record);
					} catch (error) {
						return (await handleStepError(record, error)) === "stop" ? ("stop" as const) : ("retry" as const);
					}
				});
				if (outcome === "stop") return;
				if (outcome === "retry") {
					await sleepUnlessClosed(backoffMs);
					backoffMs = Math.min(backoffMs * 2, MAXIMUM_BACKOFF_MS);
					continue;
				}
				backoffMs = 1_000;
				if (outcome === "wait") await sleepUnlessClosed(pollIntervalMs);
			}
		} finally {
			clearInterval(heartbeat);
			revocationGenerationAtJobStartByClaimId.delete(claimId);
		}
	};

	// 同一条认领只留一个定时器，更早的取代更晚的：例如 commit 被降档后排了 11 分钟的恢复，之后用户复制，复制后的
	// 第一轮对账要按自己的间隔来，不能被那个更晚的定时器吞掉。
	function scheduleJobResume(claimId: string, delayMs: number) {
		if (closed) return;
		const dueAtEpochMs = Date.now() + delayMs;
		const existing = resumeTimersByClaimId.get(claimId);
		if (existing) {
			if (existing.dueAtEpochMs <= dueAtEpochMs) return;
			clearTimeout(existing.timer);
		}
		const timer = setTimeout(() => {
			resumeTimersByClaimId.delete(claimId);
			void readPeerTaskClaimRecord(claimId)
				.then((record) => {
					if (record && peerTaskClaimRecordNeedsJob(record)) startJob(claimId);
				})
				.catch((error: unknown) => deps.warn(`[peer-task-claim] 恢复作业失败 claim=${claimId} ${String(error)}`));
		}, delayMs);
		timer.unref?.();
		resumeTimersByClaimId.set(claimId, { timer, dueAtEpochMs });
	}

	// 批量认领时下载材料与物化工作树最重：同时进行的不超过几条（缺省 4），其余排队，避免几十条同时 fetch 与写盘。
	const maximumConcurrentMaterialTransfers = deps.maximumConcurrentMaterialTransfers ?? 4;
	let activeMaterialTransfers = 0;
	const waitingMaterialTransfers: Array<() => void> = [];
	const withMaterialTransferSlot = async <T>(action: () => Promise<T>): Promise<T> => {
		if (activeMaterialTransfers >= maximumConcurrentMaterialTransfers)
			await new Promise<void>((resolveSlot) => waitingMaterialTransfers.push(resolveSlot));
		else activeMaterialTransfers += 1;
		try {
			return await action();
		} finally {
			const next = waitingMaterialTransfers.shift();
			if (next) next();
			else activeMaterialTransfers -= 1;
		}
	};

	// 作业还在跑（例如正在退避睡眠）时又被要求启动：记下来，等它退出后再跑一轮。否则复制之后排的对账定时器
	// 恰好撞上还没退出的旧作业时会被吞掉，对账就再也不会开始。
	const rerunRequestedClaimIds = new Set<string>();

	const startJob = (claimId: string) => {
		if (closed) return;
		if (jobsByClaimId.has(claimId)) {
			rerunRequestedClaimIds.add(claimId);
			return;
		}
		const job = runJob(claimId)
			.catch((error: unknown) => deps.warn(`[peer-task-claim] 作业异常 claim=${claimId} ${String(error)}`))
			.finally(() => {
				jobsByClaimId.delete(claimId);
				if (rerunRequestedClaimIds.delete(claimId)) startJob(claimId);
			});
		jobsByClaimId.set(claimId, job);
	};

	// ── 本机接口 ────────────────────────────────────────────────────────────────────

	const listTargetRepositoryHaveCommits = async (repoPath: string): Promise<string[]> => {
		const refs = await runGit(repoPath, [
			"for-each-ref",
			"--count=200",
			"--sort=-committerdate",
			"--format=%(objectname)",
			"refs/heads",
			"refs/remotes",
		]);
		return refs.ok ? [...new Set(refs.stdout.split("\n").filter((line) => /^[0-9a-f]{40,64}$/u.test(line)))] : [];
	};

	// 只迁卡片的卡到本机启动时按它的 base ref 建工作树（没有来源 HEAD 可以兜底）：本机仓库解析不了这个 ref 就先挡下，
	// 免得认领完了第一次启动才报错（例如来源卡从 A 的本地分支起步）。
	const appendCardOnlyBaseRefBlockersOfTargetRepository = async (
		sourcePreview: Pick<PeerTaskClaimPreviewResponse["source"], "cardOnlyTransferSupported" | "tasks">,
		targetRepoPath: string,
	) => {
		if (sourcePreview.cardOnlyTransferSupported !== true) return;
		for (const task of sourcePreview.tasks) {
			if (task.transferMode !== "card_only" || !task.baseRef) continue;
			const publicRef = await publicMainRef(targetRepoPath, task.baseRef);
			const resolved = await runGit(targetRepoPath, [
				"rev-parse",
				"--verify",
				"--quiet",
				"--end-of-options",
				`${publicRef ?? task.baseRef}^{commit}`,
			]);
			if (!resolved.ok)
				task.blockers.push({
					code: "card_only_base_ref_missing_on_claiming_instance",
					message: publicRef
						? "这张卡还没有工作树，目标仓库缺少已核验的 origin/main。请先运行 cross-device-sync refresh，再认领。"
						: `这张卡还没有工作树，要到本机再按它的 base ref「${task.baseRef}」建；本机仓库没有这个 ref，先在本机取得它（例如 fetch），或在来源上启动这张卡再认领。`,
				});
		}
	};

	const resolveSourcePeer = async (peerInstanceId: string) => {
		const peer = await findPairedPeerKanbanInstanceRecordWithAccessToken(peerInstanceId);
		if (!peer) throw new PeerTaskClaimRequestError("没有这个已配对实例；用 kanban instance peer list 查看。");
		return peer;
	};

	const findOpenClaimForSourceTask = async (peerInstanceId: string, sourceWorkspaceId: string, taskId: string) =>
		(await listPeerTaskClaimRecords()).find(
			(record) =>
				!isPeerTaskClaimRecordSettled(record) &&
				record.sourcePeerInstance.persistentKanbanInstanceId === peerInstanceId &&
				record.sourceTask.workspaceId === sourceWorkspaceId &&
				record.sourceTask.taskId === taskId,
		) ?? null;

	// 本机仓库扫描结果短暂缓存：同一个对话框里换目标会再预检几次，不必每次都把搜索根走一遍。
	// 只缓存「哪里有哪些仓库、remote 是什么」；是否已登记、预览指纹每次重新算。
	const localRepositoryScanCache = new Map<
		string,
		{ scannedAtEpochMs: number; result: Promise<PeerTaskClaimLocalRepositoryScanResult> }
	>();
	const scanLocalRepositoriesWithCache = (searchRootDirectoryPaths: string[]) => {
		const key = searchRootDirectoryPaths.join("\u0000");
		const cached = localRepositoryScanCache.get(key);
		if (cached && now() - cached.scannedAtEpochMs < LOCAL_REPOSITORY_SCAN_CACHE_TTL_MS) return cached.result;
		const result = scanLocalGitRepositoriesUnderDiscoveryRoots({ searchRootDirectoryPaths });
		localRepositoryScanCache.set(key, { scannedAtEpochMs: now(), result });
		result.catch(() => localRepositoryScanCache.delete(key));
		return result;
	};

	const discoverUnregisteredLocalTargetRepositories = async (input: {
		normalizedSourceOriginUrl: string | null;
		sourceRepositoryDirectoryName: string;
		registeredRepositoryPaths: string[];
	}) => {
		const roots = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: deps.localRepositoryDiscoveryPlatform ?? process.platform,
			homeDirectoryPath: deps.localRepositoryDiscoveryHomeDirectoryPath?.() ?? homedir(),
			registeredProjectPaths: input.registeredRepositoryPaths,
		});
		const scan = await scanLocalRepositoriesWithCache(roots.searchRootDirectoryPaths);
		const registeredRealPaths = new Set(
			await Promise.all(input.registeredRepositoryPaths.map((path) => realpath(path).catch(() => path))),
		);
		const matches = matchDiscoveredRepositoriesAgainstSourceRepository({
			repositories: scan.repositories.filter((repository) => !registeredRealPaths.has(repository.repositoryPath)),
			normalizedSourceOriginUrl: input.normalizedSourceOriginUrl,
			sourceRepositoryDirectoryName: input.sourceRepositoryDirectoryName,
			normalizeRemoteUrl: normalizeGitRemoteUrlForRepositoryMatching,
		});
		const candidates: PeerTaskClaimPreviewResponse["unregisteredLocalRepositoryCandidates"] = [];
		const keptMatches: typeof matches = [];
		// 每个候选要做一次显式登记预览（会逐个比对已登记项目的 git common dir）：只看排在前面的一小批。
		for (const match of matches.slice(0, 20)) {
			const registration = await previewExplicitProjectRegistration(match.repositoryPath).catch(() => null);
			// 同一个仓库已经以别的路径登记（git common dir 相同）：再登记就是重复项目，已登记的那个已在候选里。
			if (!registration || registration.registeredWorkspaceId || registration.sameRepositoryWorkspaceIds.length)
				continue;
			candidates.push({
				repositoryPath: registration.path,
				matchedBy: match.matchedBy,
				previewFingerprint: registration.previewFingerprint,
			});
			keptMatches.push({ ...match, repositoryPath: registration.path });
		}
		return {
			candidates,
			selectedRepositoryPath: selectUniqueOriginMatchedRepository(keptMatches)?.repositoryPath ?? null,
			searchedRootDirectoryPaths: roots.searchRootDirectoryPaths,
			truncated: scan.truncated,
			defaultCloneParentDirectoryPath: roots.defaultCloneParentDirectoryPath,
		};
	};

	const resolveDefaultCloneTargetPath = async (
		parentDirectoryPath: string | null,
		repositoryDirectoryName: string,
	): Promise<string | null> => {
		if (!parentDirectoryPath || !repositoryDirectoryName) return null;
		const candidate = join(parentDirectoryPath, repositoryDirectoryName);
		return (await lstat(candidate).catch(() => null)) ? null : candidate;
	};

	// 发起时的目标项目：已登记的直接用；要登记的按「添加项目」同一条路径显式登记（或克隆后登记），失败就整体不发起。
	// 重试安全：上次已经登记成功（应答丢了）时，这次预览会看到它已登记，直接用，不再登记第二次。
	const resolveOrRegisterTargetWorkspaceForStart = async (
		input: Pick<
			PeerTaskClaimStartRequest,
			"targetWorkspaceId" | "targetProjectRegistration" | "targetProjectRegistrationAuthorization"
		>,
		options: PeerTaskClaimStartOptions,
	): Promise<{
		workspaceId: string;
		registration: NonNullable<PeerTaskClaimStartResponse["target"]>["registration"];
	}> => {
		if (input.targetWorkspaceId) return { workspaceId: input.targetWorkspaceId, registration: null };
		const registration = input.targetProjectRegistration;
		if (!registration) throw new PeerTaskClaimRequestError("没有指定目标项目。");
		const register = options.registerTargetProject;
		if (!register) throw new PeerTaskClaimRequestError("这个入口不能随认领登记项目；先在本机添加目标项目再认领。");
		const callRegistrar = async (request: RuntimeProjectAddRequest) => {
			const response = await register(request).catch((error: unknown) => {
				throw new PeerTaskClaimRequestError(
					`没能登记目标项目：${error instanceof Error ? error.message : String(error)}`,
				);
			});
			if (!response.ok || !response.project)
				throw new PeerTaskClaimRequestError(`没能登记目标项目：${response.error ?? "原因未知"}`);
			return response.project.id;
		};
		if (registration.kind === "register_local_repository") {
			const preview = await previewExplicitProjectRegistration(registration.repositoryPath).catch(
				(error: unknown) => {
					throw new PeerTaskClaimRequestError(
						`读不了这个仓库：${error instanceof Error ? error.message : String(error)}`,
					);
				},
			);
			if (preview.registeredWorkspaceId) return { workspaceId: preview.registeredWorkspaceId, registration: null };
			if (preview.sameRepositoryWorkspaceIds.length)
				throw new PeerTaskClaimRequestError(
					"这个仓库已经以另一个路径在本机登记过了（同一个 git 仓库）；请改选那个已登记的项目，避免重复登记。",
				);
			if (preview.previewFingerprint !== registration.previewFingerprint)
				throw new PeerTaskClaimRequestError("这个仓库或本机的项目登记在预检之后变了，请重新预检后再认领。");
			return {
				workspaceId: await callRegistrar({
					path: preview.path,
					previewFingerprint: preview.previewFingerprint,
					...(input.targetProjectRegistrationAuthorization
						? { authorization: input.targetProjectRegistrationAuthorization }
						: {}),
				}),
				registration: "registered_local_repository",
			};
		}
		if (!isAbsolute(registration.targetPath) && !registration.targetPath.startsWith("~/"))
			throw new PeerTaskClaimRequestError("克隆目标路径必须是绝对路径（或以 ~/ 开头）。");
		const targetPath = resolveProjectInputPath(registration.targetPath, homedir());
		if (await lstat(targetPath).catch(() => null)) {
			const existing = await previewExplicitProjectRegistration(targetPath).catch(() => null);
			// 上次克隆并登记成功、应答丢失后的重试：只有已登记的仓库确实就是要克隆的那个仓库才沿用。路径上碰巧是另一个
			// 已登记项目（或它的子目录）时，绝不能把来源任务认领进去。
			if (existing?.registeredWorkspaceId) {
				if (await repositoryHasRemoteMatchingUrl(existing.path, registration.gitUrl))
					return { workspaceId: existing.registeredWorkspaceId, registration: null };
				throw new PeerTaskClaimRequestError(
					`克隆目标路径 ${targetPath} 已经是本机另一个已登记项目（${existing.path}），它不是来源仓库；请换一个路径。`,
				);
			}
			throw new PeerTaskClaimRequestError(
				`克隆目标路径已存在：${targetPath}。如果它就是这个仓库，改选「登记这个仓库」；否则换一个路径。`,
			);
		}
		return {
			workspaceId: await callRegistrar({ gitUrl: registration.gitUrl, path: targetPath }),
			registration: "cloned_and_registered",
		};
	};

	// 发起前预检的一张卡为什么不能发起认领；能发起时返回 null。
	const describeSourceTaskThatCannotStartClaim = (
		task: PeerTaskReleasePreviewResponse["tasks"][number],
		input: Pick<PeerTaskClaimStartRequest, "expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId">,
	): PeerTaskClaimStartResponse["notStarted"][number] | null => {
		if (!task.found || task.taskIncarnationCreatedAtEpochMs === null || task.blockers.length)
			return {
				taskId: task.taskId,
				message: task.found ? "来源上的这张卡当前不能迁出。" : "来源上找不到这张卡。",
				blockers: task.blockers,
			};
		const expectedIncarnation = input.expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId?.[task.taskId];
		if (expectedIncarnation !== undefined && expectedIncarnation !== task.taskIncarnationCreatedAtEpochMs)
			return {
				taskId: task.taskId,
				message: "来源上的这张卡已经换代（删除后任务号被复用），与预检时看到的不是同一张；请重新预检。",
				blockers: [],
			};
		return null;
	};

	// 随认领登记或克隆目标项目之前的来源预检：克隆地址必须就是来源仓库的 origin（地址由界面提供，服务端不能照单全收）；
	// 返回不能发起的卡。全部不能发起时调用方不登记、不克隆。登记成功后照常再按目标仓库预检一次（体量按增量算）。
	const preflightSourceBeforeTargetProjectRegistration = async (
		input: PeerTaskClaimStartRequest,
		pending: string[],
	): Promise<PeerTaskClaimStartResponse["notStarted"]> => {
		const registration = input.targetProjectRegistration;
		// 没指定目标：resolveOrRegisterTargetWorkspaceForStart 会给出原因。
		if (!registration) return [];
		const localRepositoryPath =
			registration.kind === "register_local_repository" ? registration.repositoryPath : null;
		const haves = localRepositoryPath ? await listTargetRepositoryHaveCommits(localRepositoryPath) : [];
		const client = await clientFor(
			input.sourcePeerInstanceId,
			input.sourceWorkspaceId,
			batchedSourceRequestTimeoutMs(pending.length),
		);
		const source = await client.taskPeerRelease.preview.query({
			taskIds: pending,
			prerequisiteHaveCommits: haves,
		});
		if (registration.kind === "clone_repository") {
			const sourceOrigin = source.repository.originUrlWithoutCredentials;
			if (
				!sourceOrigin ||
				normalizeGitRemoteUrlForRepositoryMatching(sourceOrigin) !==
					normalizeGitRemoteUrlForRepositoryMatching(registration.gitUrl)
			)
				throw new PeerTaskClaimRequestError(
					"克隆地址与来源仓库的 origin 不一致：随认领只能克隆来源这张卡所在的仓库。",
				);
			downgradeEstimatedTransferSizeBlockersWithoutTargetRepository(source);
		} else if (localRepositoryPath)
			await appendCardOnlyBaseRefBlockersOfTargetRepository(source, localRepositoryPath);
		return source.tasks.flatMap((task) => {
			const entry = describeSourceTaskThatCannotStartClaim(task, input);
			return entry ? [entry] : [];
		});
	};

	// 只读：要随认领登记（或克隆到）的目标此刻是否已经是本机登记的项目（克隆目标还要确实是同一个仓库）。
	const findAlreadyRegisteredTargetOfRegistration = async (
		input: PeerTaskClaimStartRequest,
	): Promise<PeerTaskClaimStartResponse["target"]> => {
		const registration = input.targetProjectRegistration;
		if (!registration) return null;
		let registeredWorkspaceId: string | null = null;
		if (registration.kind === "register_local_repository")
			registeredWorkspaceId =
				(await previewExplicitProjectRegistration(registration.repositoryPath).catch(() => null))
					?.registeredWorkspaceId ?? null;
		else if (isAbsolute(registration.targetPath) || registration.targetPath.startsWith("~/")) {
			const existing = await previewExplicitProjectRegistration(
				resolveProjectInputPath(registration.targetPath, homedir()),
			).catch(() => null);
			if (
				existing?.registeredWorkspaceId &&
				(await repositoryHasRemoteMatchingUrl(existing.path, registration.gitUrl))
			)
				registeredWorkspaceId = existing.registeredWorkspaceId;
		}
		const scope = registeredWorkspaceId
			? await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(registeredWorkspaceId)
			: null;
		return scope ? { workspaceId: scope.workspaceId, workspacePath: scope.repoPath, registration: null } : null;
	};

	// 用户选的未登记仓库：确认它确实是一个 git 仓库、还没登记（登记了就该用已登记项目），只读。
	const resolveUnregisteredTargetRepositoryPath = async (
		repositoryPath: string,
	): Promise<{ path: string; previewFingerprint: string }> => {
		const registration = await previewExplicitProjectRegistration(repositoryPath).catch((error: unknown) => {
			throw new PeerTaskClaimRequestError(
				`读不了这个仓库：${error instanceof Error ? error.message : String(error)}`,
			);
		});
		if (registration.registeredWorkspaceId)
			throw new PeerTaskClaimRequestError("这个仓库已经在本机登记过了，请改选已登记的项目。");
		if (registration.sameRepositoryWorkspaceIds.length)
			throw new PeerTaskClaimRequestError(
				"这个仓库已经以另一个路径在本机登记过了（同一个 git 仓库）；请改选那个已登记的项目，避免重复登记。",
			);
		return { path: registration.path, previewFingerprint: registration.previewFingerprint };
	};

	const preview = async (input: PeerTaskClaimPreviewRequest): Promise<PeerTaskClaimPreviewResponse> => {
		await resolveSourcePeer(input.sourcePeerInstanceId);
		const target = input.targetWorkspaceId
			? await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(input.targetWorkspaceId)
			: null;
		if (input.targetWorkspaceId && !target) throw new PeerTaskClaimRequestError("目标项目没有在本机登记。");
		const unregisteredTargetRepository =
			!target && input.targetUnregisteredRepositoryPath
				? await resolveUnregisteredTargetRepositoryPath(input.targetUnregisteredRepositoryPath)
				: null;
		const unregisteredTargetRepositoryPath = unregisteredTargetRepository?.path ?? null;
		const targetRepositoryPath = target?.repoPath ?? unregisteredTargetRepositoryPath;
		const haves = targetRepositoryPath ? await listTargetRepositoryHaveCommits(targetRepositoryPath) : [];
		const client = await clientFor(
			input.sourcePeerInstanceId,
			input.sourceWorkspaceId,
			batchedSourceRequestTimeoutMs(input.taskIds.length),
		);
		const source = await client.taskPeerRelease.preview.query({
			taskIds: input.taskIds,
			prerequisiteHaveCommits: haves,
		});
		if (targetRepositoryPath) await appendCardOnlyBaseRefBlockersOfTargetRepository(source, targetRepositoryPath);
		// 没有目标仓库时体量按完整历史估算：只可能是克隆，克隆后按本机已有的提交重新估算，这里不能据此挡住。
		else downgradeEstimatedTransferSizeBlockersWithoutTargetRepository(source);
		const candidates: PeerTaskClaimPreviewResponse["targetProjectCandidates"] = [];
		const sourceOrigin = source.repository.originUrlWithoutCredentials
			? normalizeGitRemoteUrlForRepositoryMatching(source.repository.originUrlWithoutCredentials)
			: null;
		const registeredEntries = await listWorkspaceIndexEntries();
		for (const entry of registeredEntries) {
			const origin = await runGit(entry.repoPath, ["remote", "get-url", "origin"]);
			if (sourceOrigin && origin.ok && normalizeGitRemoteUrlForRepositoryMatching(origin.stdout) === sourceOrigin)
				candidates.push({ workspaceId: entry.workspaceId, workspacePath: entry.repoPath, matchedBy: "origin_url" });
			else if (basename(entry.repoPath) === source.repository.repositoryDirectoryName)
				candidates.push({
					workspaceId: entry.workspaceId,
					workspacePath: entry.repoPath,
					matchedBy: "directory_name",
				});
		}
		const runtimeConfig = await loadRuntimeConfig(
			targetRepositoryPath ?? candidates[0]?.workspacePath ?? process.cwd(),
		);
		const existingOpenClaims: PeerTaskClaimPreviewResponse["existingOpenClaims"] = [];
		for (const taskId of input.taskIds) {
			const open = await findOpenClaimForSourceTask(input.sourcePeerInstanceId, input.sourceWorkspaceId, taskId);
			if (open) existingOpenClaims.push({ taskId, claimId: open.claimId, phase: open.phase });
		}
		const codexAdapter = harnessRegistry.getAdapter("codex");
		const codexCliVersions = {
			source: source.sourceNativeAgentCliVersions?.codex ?? null,
			target: (await codexAdapter?.readCliVersionForPreview?.()) ?? null,
		};
		const codexVersionsDiffer = Boolean(
			codexCliVersions.source && codexCliVersions.target && codexCliVersions.source !== codexCliVersions.target,
		);
		const codexMismatchNotice = codexAdapter?.describeCliVersionMismatchNotice?.(
			codexCliVersions.source,
			codexCliVersions.target,
		);
		if (codexVersionsDiffer && codexMismatchNotice)
			for (const task of source.tasks)
				for (const session of task.sessions)
					if (session.agentId === "codex" && session.expectedContinuation === "native_resume")
						session.reason = `${session.reason} ${codexMismatchNotice}`;
		const discovery = await discoverUnregisteredLocalTargetRepositories({
			normalizedSourceOriginUrl: sourceOrigin,
			sourceRepositoryDirectoryName: source.repository.repositoryDirectoryName,
			registeredRepositoryPaths: registeredEntries.map((entry) => entry.repoPath),
		});
		// 显式指定的未登记仓库总在候选里（带这次算的预览指纹）：扫描截断或缓存过期没扫到它时，界面的选择不该被清掉。
		if (
			unregisteredTargetRepository &&
			!discovery.candidates.some((candidate) => candidate.repositoryPath === unregisteredTargetRepository.path)
		)
			discovery.candidates.push({
				repositoryPath: unregisteredTargetRepository.path,
				matchedBy:
					source.repository.originUrlWithoutCredentials &&
					(await repositoryHasRemoteMatchingUrl(
						unregisteredTargetRepository.path,
						source.repository.originUrlWithoutCredentials,
					))
						? "origin_url"
						: "directory_name",
				previewFingerprint: unregisteredTargetRepository.previewFingerprint,
			});
		const hasRegisteredOriginMatch = candidates.some((candidate) => candidate.matchedBy === "origin_url");
		const hasUnregisteredOriginMatch = discovery.candidates.some((candidate) => candidate.matchedBy === "origin_url");
		const cloneSuggestion =
			source.repository.originUrlWithoutCredentials && !hasRegisteredOriginMatch && !hasUnregisteredOriginMatch
				? {
						gitUrl: source.repository.originUrlWithoutCredentials,
						defaultTargetPath: await resolveDefaultCloneTargetPath(
							discovery.defaultCloneParentDirectoryPath,
							source.repository.repositoryDirectoryName,
						),
					}
				: null;
		// 只在唯一一个按 origin URL 匹配到的已登记候选时自动选中；只按目录名匹配到的可能是无关仓库，从不自动选，
		// 也不妨碍唯一的同源候选被选中。
		const registeredOriginMatches = candidates.filter((candidate) => candidate.matchedBy === "origin_url");
		const selectedTargetWorkspaceId =
			target?.workspaceId ??
			(registeredOriginMatches.length === 1 ? (registeredOriginMatches[0]?.workspaceId ?? null) : null);
		return {
			source,
			codexCliVersions: { ...codexCliVersions, differ: codexVersionsDiffer },
			targetProjectCandidates: candidates,
			selectedTargetWorkspaceId,
			unregisteredLocalRepositoryCandidates: discovery.candidates,
			// 已登记的同源候选优先：有就不替用户去登记一个新的。只按目录名对上的已登记项目不算数——本机找到的唯一同源
			// 仓库比它可信。
			selectedUnregisteredLocalRepositoryPath:
				unregisteredTargetRepositoryPath ??
				(!target && registeredOriginMatches.length === 0 ? discovery.selectedRepositoryPath : null),
			cloneSuggestion,
			localRepositoryDiscovery: {
				searchedRootDirectoryPaths: discovery.searchedRootDirectoryPaths,
				truncated: discovery.truncated,
			},
			targetDefaultTaskAgentPermissionMode: resolveTaskAgentPermissionModeFromLegacyAutonomousFlag(
				runtimeConfig.agentAutonomousModeEnabled,
			),
			existingOpenClaims,
		};
	};

	// 同一来源项目的发起串行执行：查已有认领、预检、落盘新记录之间不能交错，否则并发发起会给同一张卡建出两条认领。
	const startChainBySourceWorkspace = new Map<string, Promise<unknown>>();

	const start = async (
		input: PeerTaskClaimStartRequest,
		initiator: PeerTaskClaimStartInitiator,
		options: PeerTaskClaimStartOptions = {},
	): Promise<PeerTaskClaimStartResponse> => {
		const key = `${input.sourcePeerInstanceId}\u0000${input.sourceWorkspaceId}`;
		const previous = startChainBySourceWorkspace.get(key) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => startSerially(input, initiator, options));
		startChainBySourceWorkspace.set(key, run);
		try {
			return await run;
		} finally {
			if (startChainBySourceWorkspace.get(key) === run) startChainBySourceWorkspace.delete(key);
		}
	};

	const startSerially = async (
		input: PeerTaskClaimStartRequest,
		{ claimInitiator, ledgerActorEnvelope }: PeerTaskClaimStartInitiator,
		options: PeerTaskClaimStartOptions,
	): Promise<PeerTaskClaimStartResponse> => {
		const peer = await resolveSourcePeer(input.sourcePeerInstanceId);
		if (input.keepSourceAgentPermissionMode && !input.agentPermissionModeAuthorization)
			throw new PeerTaskClaimRequestError(
				"保留来源卡更宽的权限档位需要本机用户明确授权：请附上授权原话与来源（--authorization-user-quote / --authorization-source-reference）。",
			);
		const claims: PeerTaskClaimStartResponse["claims"] = [];
		const notStarted: PeerTaskClaimStartResponse["notStarted"] = [];
		const pending: string[] = [];
		for (const taskId of input.taskIds) {
			const open = await findOpenClaimForSourceTask(input.sourcePeerInstanceId, input.sourceWorkspaceId, taskId);
			if (open) {
				claims.push({ taskId, claimId: open.claimId, reusedExistingOpenClaim: true, record: open });
				startJob(open.claimId);
			} else pending.push(taskId);
		}
		// 要随认领登记（或克隆）目标项目时，先确认有可发起的卡、克隆的就是来源仓库，再登记：认领发起不了，
		// 项目也不该已经登记或克隆好了。
		if (!input.targetWorkspaceId) {
			if (!pending.length) {
				const reusedTarget = claims[0]?.record.target;
				return { target: reusedTarget ? { ...reusedTarget, registration: null } : null, claims, notStarted };
			}
			const preflightNotStarted = await preflightSourceBeforeTargetProjectRegistration(input, pending);
			if (preflightNotStarted.length === pending.length)
				return {
					// 不登记、不克隆；目标本来就已登记（例如重放上次成功的请求）时照样报出来。
					target: await findAlreadyRegisteredTargetOfRegistration(input),
					claims,
					notStarted: [...notStarted, ...preflightNotStarted],
				};
		}
		const resolvedTarget = await resolveOrRegisterTargetWorkspaceForStart(input, options);
		const target = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(resolvedTarget.workspaceId);
		if (!target)
			throw new PeerTaskClaimRequestError(
				"目标项目没有在本机登记。先按显式登记流程登记（或克隆后登记）目标项目，再认领。",
			);
		const targetSummary: PeerTaskClaimStartResponse["target"] = {
			workspaceId: target.workspaceId,
			workspacePath: target.repoPath,
			registration: resolvedTarget.registration,
		};
		if (pending.length) {
			// 代次与标题在预检时自动绑定：认领的是此刻看到的这一代卡。来源逐张检查 Git 工作状态，批越大越慢：时限按卡数放宽。
			const client = await clientFor(
				input.sourcePeerInstanceId,
				input.sourceWorkspaceId,
				batchedSourceRequestTimeoutMs(pending.length),
			);
			const haves = await listTargetRepositoryHaveCommits(target.repoPath);
			const sourcePreview = await client.taskPeerRelease.preview.query({
				taskIds: pending,
				// 带上目标仓库已有的提交：体量按增量估算，大仓库不会因为完整历史被误判超限。
				prerequisiteHaveCommits: haves,
			});
			await appendCardOnlyBaseRefBlockersOfTargetRepository(sourcePreview, target.repoPath);
			// 一次发起多张卡、来源也支持时编成一批：来源为整批打一个共享 bundle，受理只需一次往返。
			const startableTaskCount = sourcePreview.tasks.filter(
				(task) => task.found && task.taskIncarnationCreatedAtEpochMs !== null && task.blockers.length === 0,
			).length;
			const batchId =
				sourcePreview.batchedReleaseSupported === true && startableTaskCount >= 2 ? randomUUID() : null;
			const createdRecords: PeerTaskClaimRecord[] = [];
			// 中途写盘或分配任务号失败时，已经落盘的认领照样交给作业（否则要等下次发起或 runtime 重启才会推进）。
			try {
				for (const task of sourcePreview.tasks) {
					const notStartedEntry = describeSourceTaskThatCannotStartClaim(task, input);
					if (notStartedEntry || task.taskIncarnationCreatedAtEpochMs === null) {
						if (notStartedEntry) notStarted.push(notStartedEntry);
						continue;
					}
					const board = await loadWorkspaceBoardById(target.workspaceId);
					const reservedTargetTaskId =
						(await allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
							requestingWorkspaceId: target.workspaceId,
							preferredTaskIds: [task.taskId],
						})) ??
						(board.columns.some((column) => column.cards.some((card) => card.id === task.taskId))
							? createUniqueTaskId(
									new Set(board.columns.flatMap((column) => column.cards.map((card) => card.id))),
									() => randomUUID(),
								)
							: task.taskId);
					const claimId = randomUUID();
					const record: PeerTaskClaimRecord = {
						schemaVersion: 1,
						claimId,
						createdAtEpochMs: now(),
						updatedAtEpochMs: now(),
						sourcePeerInstance: {
							persistentKanbanInstanceId: peer.persistentKanbanInstanceId,
							displayName: peer.displayName,
						},
						sourceTask: {
							workspaceId: input.sourceWorkspaceId,
							taskId: task.taskId,
							taskIncarnationCreatedAtEpochMs: task.taskIncarnationCreatedAtEpochMs,
						},
						sourceTaskTitle: task.title,
						transferMode:
							sourcePreview.doneReadOnlyArchiveTransferSupported === true &&
							task.transferMode === "done_read_only_archive"
								? "done_read_only_archive"
								: sourcePreview.cardOnlyTransferSupported === true && task.transferMode === "card_only"
									? "card_only"
									: "git_worktree",
						batchId,
						sourceSupportsBinaryMaterialStream: sourcePreview.binaryMaterialStreamSupported === true,
						sourceSupportsCompressedPortableArchive: sourcePreview.compressedPortableArchiveSupported === true,
						target: { workspaceId: target.workspaceId, workspacePath: target.repoPath },
						reservedTargetTaskId,
						busyStrategy: input.busyStrategy,
						claimInitiator,
						keepSourceAgentPermissionMode: input.keepSourceAgentPermissionMode,
						agentPermissionModeAuthorization: input.agentPermissionModeAuthorization ?? null,
						phase: "preparing",
						sourceObservedPhase: "unknown",
						sourceWaitingFor: null,
						manifest: null,
						manifestSha256: null,
						verifiedBlobSha256s: [],
						targetTaskIncarnationCreatedAtEpochMs: null,
						readbackEvidence: null,
						commitFirstSentAtEpochMs: null,
						activatedAtEpochMs: null,
						sourceAcknowledgedAtEpochMs: null,
						rejectionBlockers: [],
						notices: task.notices,
						lastError: null,
						outcome: null,
						custodianRuntimeProcessInstanceId: null,
						createdLocalBranchName: null,
						sessionImport: null,
						sideStoreImport: null,
						sourceRelationNeighborhoodSnapshotState: null,
						copyAsIndependentTaskRequest: null,
						claimInitiatorLedgerActorEnvelope: ledgerActorEnvelope,
						sourceTaskCreationOrigin: null,
						creationOriginImportEventRecordedAtEpochMs: null,
						copyReconciliation: null,
						sourceAssertedRelationImportSettledAtEpochMs: null,
						offlineCapsuleReconciliationContext: null,
						capsuleTimestampsSnapshot: null,
						terminalStateSync: null,
					};
					// 第一次发送之前先落盘 claimId 与预留的任务号。
					await mutatePeerTaskClaimRecord(claimId, () => ({ next: record, result: undefined }));
					claims.push({ taskId: task.taskId, claimId, reusedExistingOpenClaim: false, record });
					createdRecords.push(record);
				}
				if (batchId && createdRecords.length)
					await sendBatchedInitialReleaseRequest(client, createdRecords, haves).catch((error: unknown) =>
						// 批量受理失败（网络等）：记录都还在 preparing，各作业按原逻辑逐条重试（按 claimId 幂等）。
						deps.warn(`[peer-task-claim] 批量受理请求失败，改为逐条发起 batch=${batchId} ${String(error)}`),
					);
			} finally {
				for (const record of createdRecords) startJob(record.claimId);
			}
		}
		// 应答给出最新的记录（批量受理可能已经把某张写成被拒）。
		for (const claim of claims) claim.record = (await readPeerTaskClaimRecord(claim.claimId)) ?? claim.record;
		return { target: targetSummary, claims, notStarted };
	};

	// 一批认领的受理一次发完：应答逐条写回各自记录，作业从 awaiting_source_freeze 接着做（被拒的直接结束）。
	const sendBatchedInitialReleaseRequest = async (
		client: TRPCClient<RuntimeAppRouter>,
		records: PeerTaskClaimRecord[],
		haves: string[],
	) => {
		const response = await client.taskPeerRelease.request.mutate({
			items: records.map((record) => ({
				claimId: record.claimId,
				sourceTask: record.sourceTask,
				busyStrategy: record.busyStrategy,
				...(record.transferMode === "card_only" || record.transferMode === "done_read_only_archive"
					? { transferMode: record.transferMode }
					: {}),
				...(record.batchId ? { batchId: record.batchId } : {}),
				...(record.sourceSupportsCompressedPortableArchive
					? {
							acceptedPortableArchiveEncodings: supportedPortableArchiveCompressionEncodings(),
							sharedNativeConversationArchiveSupported: true,
						}
					: {}),
			})),
			prerequisiteHaveCommits: haves,
		});
		const sentClaimIds = new Set(records.map((record) => record.claimId));
		for (const outcome of response.results) {
			// 只认这次发出去的认领：应答里别的 claimId（来源出错或不可信）不能改写本机别的认领。
			if (!sentClaimIds.has(outcome.claimId)) continue;
			await withClaimMutex(outcome.claimId, async () => {
				const latest = await readPeerTaskClaimRecord(outcome.claimId);
				if (latest?.phase !== "preparing") return;
				if (outcome.outcome === "rejected")
					await update(outcome.claimId, () => ({
						phase: "failed",
						outcome: { code: "rejected_by_source", message: outcome.message },
						rejectionBlockers: outcome.blockers,
						custodianRuntimeProcessInstanceId: null,
					}));
				else
					await update(outcome.claimId, () => ({
						phase: "awaiting_source_freeze",
						sourceObservedPhase: outcome.status.found ? outcome.status.phase : "unknown",
					}));
			});
		}
	};

	const listStatus = async (claimIds?: string[]) => {
		const records = await listPeerTaskClaimRecords();
		return { claims: claimIds?.length ? records.filter((record) => claimIds.includes(record.claimId)) : records };
	};

	// 用户在 commit 之前丢弃：先请来源取消（取消不到也无妨，来源的租约过期后自动中止），再清理本机。
	// commit 发出之后不能丢弃：执行归属可能已经转过来，只能对账（或在来源永久不可用时复制为独立新任务）。
	const discard = async (claimId: string) =>
		await withClaimMutex(claimId, async () => {
			const record = await readPeerTaskClaimRecord(claimId);
			if (!record) return { discarded: false, message: "没有这条认领。", record: null };
			if (isPeerTaskClaimRecordSettled(record)) return { discarded: false, message: "这条认领已经结束。", record };
			let sourceStatus: PeerTaskReleaseStatus | null = null;
			try {
				const client = await sourceClientOf(record);
				if (record.phase !== "preparing") {
					const cancelled = await client.taskPeerRelease.cancel.mutate({ claimId });
					sourceStatus = cancelled.status;
					if (cancelled.outcome === "already_released") {
						await activate(record);
						return {
							discarded: false,
							message: "来源已经确认迁出，任务已在本机激活，不能再丢弃。",
							record: await readPeerTaskClaimRecord(claimId),
						};
					}
				}
			} catch {
				sourceStatus = null;
			}
			if (record.phase === "commit_sent" && !(sourceStatus?.found && sourceStatus.phase === "aborted"))
				return {
					discarded: false,
					message: "已经向来源提交过认领，结果未确认，不能丢弃；等来源可达后会自动对账。",
					record,
				};
			await settleAsDiscarded(record, "discarded_by_user", "用户在提交之前丢弃了认领。");
			return {
				discarded: true,
				message: "已丢弃认领，本机的卡与工作树已清理。",
				record: await readPeerTaskClaimRecord(claimId),
			};
		});

	// 来源永久不可用、又已经向它提交过（或物化之后再也联系不上）时，本机用户唯一的出路：把已物化、被围栏的卡转成
	// 独立的可执行卡。没有来源的迁出证据，来源那张卡可能还在甚至还在跑，所以须明确授权，卡上留醒目标记，认领不算激活。
	// 复制的实际执行。复制决定先落盘（copyAsIndependentTaskRequest），这里可以从任何中断处重做：会话与附属存储的导入
	// 各自幂等，写卡与记阶段都是覆盖写。作业见到复制决定就只做这一件事，不再继续认领（不会再发 commit）。
	const completeCopyAsIndependentTask = async (record: PeerTaskClaimRecord): Promise<PeerTaskClaimRecord | null> => {
		const request = record.copyAsIndependentTaskRequest;
		if (!request) return record;
		if (record.targetTaskIncarnationCreatedAtEpochMs === null) throw new Error("认领记录缺少本机卡的代次。");
		// 来源永久不可用时这是唯一的出路，所以复制同样带上会话与附属存储（与激活同一套导入）。
		const withContent = await importSideStoresBeforeActivation(await importSessionsBeforeActivation(record));
		await writeTaskCardPeerInstanceOwnershipTransfer({
			workspaceId: record.target.workspaceId,
			workspacePath: record.target.workspacePath,
			taskId: record.reservedTargetTaskId,
			taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
			expectedClaimIdBeforeWrite: record.claimId,
			nextTransfer: copiedTransferOf(withContent, {
				state: "watching",
				changedAtEpochMs: now(),
				message: null,
				sourceAbortReason: null,
			}),
			intent: intentFor("peer_instance_task_claim_copied_without_source_release_evidence"),
		});
		const firstCheckDelayMs = nextCopyReconciliationDelay(record.claimId);
		const copied = await update(record.claimId, (latest) => ({
			phase: "copied_as_independent_task",
			outcome: {
				code: "copied_without_source_release_evidence",
				message: `用户授权复制为独立新任务（${request.authorization.sourceReference}）：「${request.authorization.userQuote}」。来源上的卡没有迁出证据，可能仍在；本机会在后台继续与来源对账。`,
			},
			lastError: null,
			custodianRuntimeProcessInstanceId: null,
			// 中途重启后重做复制时保留已有的对账进度。
			copyReconciliation: latest.copyReconciliation ?? {
				state: "watching",
				startedAtEpochMs: now(),
				lastCheckedAtEpochMs: null,
				nextCheckAtEpochMs: now() + firstCheckDelayMs,
				consecutiveNotFoundCount: 0,
				lastObservedSourcePhase: latest.sourceObservedPhase,
				message: null,
				settledAtEpochMs: null,
				stopRequest: null,
			},
		}));
		broadcastTarget(record);
		await removePeerTaskClaimMaterial(record.claimId).catch(() => undefined);
		// 复制出来的卡的创始来源同样是来源卡的（与 10d58 约定：复制也写导入事件）。
		if (copied) await settleCreationOriginImport(copied).catch(() => undefined);
		if (copied && isPeerTaskClaimRecordAwaitingCopyReconciliation(copied))
			scheduleJobResume(record.claimId, firstCheckDelayMs);
		return copied;
	};

	const copyAsIndependentTask = async (
		claimId: string,
		authorization: { userQuote: string; sourceReference: string },
	) =>
		await withClaimMutex(claimId, async () => {
			const record = await readPeerTaskClaimRecord(claimId);
			if (!record) return { copied: false, message: "没有这条认领。", record: null };
			if (record.phase === "copied_as_independent_task")
				return { copied: true, message: "已经复制为本机的独立任务。", record };
			if (record.phase !== "materialized" && record.phase !== "commit_sent")
				return {
					copied: false,
					message: "只有本机已经物化、正在等来源确认的认领才能复制为独立新任务。",
					record,
				};
			if (record.targetTaskIncarnationCreatedAtEpochMs === null)
				return { copied: false, message: "认领记录缺少本机卡的代次。", record };
			const requested = record.copyAsIndependentTaskRequest
				? record
				: ((await update(claimId, () => ({
						copyAsIndependentTaskRequest: { requestedAtEpochMs: now(), authorization },
					}))) ?? record);
			try {
				const copied = await completeCopyAsIndependentTask(requested);
				return {
					copied: true,
					message:
						"已复制为本机的独立任务。本机会在后台继续与来源对账：来源重连、仍冻结且冻结之后没被改过时，这张卡自动转为正常认领（来源卡变为已迁出）；来源已中止迁出时标记为与来源分叉。",
					record: copied,
				};
			} catch (error) {
				// 决定已经落盘：作业接着做完，不会回到正常认领。
				startJob(claimId);
				return {
					copied: false,
					message: `已记下复制决定，复制途中出错，后台会接着做完：${error instanceof Error ? error.message : String(error)}`,
					record: await readPeerTaskClaimRecord(claimId),
				};
			}
		});

	// 本机用户停止对账：不再查来源、不再续租。请来源解除围栏（取消不到也无妨，租约到期后自动解除）；来源恰好已经
	// 迁出的，执行归属其实已在本机，照样转为认领。
	const stopCopyReconciliation = async (
		claimId: string,
		request: {
			authorization: { userQuote: string; sourceReference: string };
			initiator: PeerTaskClaimInitiator;
		},
	) =>
		await withClaimMutex(claimId, async () => {
			const record = await readPeerTaskClaimRecord(claimId);
			if (!record) return { stopped: false, upgradedToClaim: false, message: "没有这条认领。", record: null };
			if (!isPeerTaskClaimRecordAwaitingCopyReconciliation(record))
				return { stopped: false, upgradedToClaim: false, message: "这条认领不在与来源对账。", record };
			// 先记下停止的来历（发起者与授权），再去请来源解除围栏。
			await updateCopyReconciliation(claimId, () => ({
				stopRequest: {
					requestedAtEpochMs: now(),
					initiator: request.initiator,
					authorization: request.authorization,
				},
			}));
			const pendingResume = resumeTimersByClaimId.get(claimId);
			if (pendingResume) {
				clearTimeout(pendingResume.timer);
				resumeTimersByClaimId.delete(claimId);
			}
			let cancelled: PeerTaskReleaseCancelResponse | null = null;
			try {
				const client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
				cancelled = await client.taskPeerRelease.cancel.mutate({ claimId });
			} catch {
				cancelled = null;
			}
			if (cancelled?.outcome === "already_released") {
				await upgradeCopiedClaimAfterSourceRelease(record);
				return {
					stopped: false,
					upgradedToClaim: true,
					message: "来源其实已经确认迁出：这张卡已转为正常认领。",
					record: await readPeerTaskClaimRecord(claimId),
				};
			}
			const by = describePeerTaskClaimInitiatorForMessage(request.initiator);
			// 取消不到来源时，来源上的结果是未知的：它若仍冻结，不再续租后由租约到期解除；它若已确认迁出（commit 生效、
			// 应答丢了），来源上的卡已是只读的已迁出卡。如实记下，不写成「两边各自独立」。
			await settleCopyReconciliation(
				record,
				"stopped",
				cancelled?.outcome === "aborted"
					? `${by}停止了与来源的对账，已请来源解除围栏；两边的卡各自独立。`
					: cancelled?.outcome === "not_found"
						? `${by}停止了与来源的对账；来源找不到这次认领，来源上的结果未知。`
						: `${by}停止了与来源的对账；当时来源不可达，来源上的结果未知：来源若仍冻结，租约到期后会自动解除围栏；若已确认迁出，来源上的卡是只读的已迁出卡。`,
				{ writeCard: true },
			);
			return {
				stopped: true,
				upgradedToClaim: false,
				message: "已停止与来源的对账。",
				record: await readPeerTaskClaimRecord(claimId),
			};
		});

	// ── B→A 墓碑终态同步（D3 推荐方案）────────────────────────────────────────────────────
	const syncTerminalStateForClaimRecord = async (
		record: PeerTaskClaimRecord,
	): Promise<PeerTaskClaimSyncTerminalStatesToSourcesResponse["results"][number]> => {
		const sync = record.terminalStateSync;
		if (!sync || record.targetTaskIncarnationCreatedAtEpochMs === null) {
			return {
				claimId: record.claimId,
				targetTaskId: record.reservedTargetTaskId,
				sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				outcome: "rejected",
				message: "认领记录尚未记录待同步的终态。",
			};
		}
		if (sync.state === "synced") {
			return {
				claimId: record.claimId,
				targetTaskId: record.reservedTargetTaskId,
				sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				outcome: "already_synced",
				message: "终态已同步至来源实例。",
			};
		}
		const paired = await findPairedPeerKanbanInstanceRecordWithAccessToken(
			record.sourcePeerInstance.persistentKanbanInstanceId,
		);
		if (!paired) {
			await update(record.claimId, (latest) => ({
				terminalStateSync: latest.terminalStateSync
					? {
							...latest.terminalStateSync,
							lastAttemptAtEpochMs: now(),
							message: "来源实例尚未配对，待配对并上线后自动同步终态。",
						}
					: null,
			}));
			return {
				claimId: record.claimId,
				targetTaskId: record.reservedTargetTaskId,
				sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				outcome: "deferred_unreachable",
				message: "来源实例尚未配对，已保留待同步。",
			};
		}
		const sentTerminalKind = sync.terminalKind;
		const sentObservedAtEpochMs = sync.observedAtEpochMs;
		try {
			const client = await sourceClientOf(record, COPY_RECONCILIATION_REQUEST_TIMEOUT_MS);
			const preview = await client.taskPeerRelease.preview.query({
				taskIds: [record.sourceTask.taskId],
				prerequisiteHaveCommits: [],
			});
			if (preview.terminalStateSyncSupported !== true) {
				await update(record.claimId, (latest) => {
					if (
						!latest.terminalStateSync ||
						latest.terminalStateSync.terminalKind !== sentTerminalKind ||
						latest.terminalStateSync.observedAtEpochMs !== sentObservedAtEpochMs ||
						latest.terminalStateSync.state === "synced"
					) {
						return {};
					}
					return {
						terminalStateSync: {
							...latest.terminalStateSync,
							state: "unsupported_by_source",
							lastAttemptAtEpochMs: now(),
							message: "来源实例版本尚未支持墓碑终态同步。",
						},
					};
				});
				return {
					claimId: record.claimId,
					targetTaskId: record.reservedTargetTaskId,
					sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
					outcome: "unsupported_by_source",
					message: "来源实例版本尚未支持墓碑终态同步。",
				};
			}
			const response = await client.taskPeerRelease.syncClaimedTaskTerminalState.mutate({
				claimId: record.claimId,
				sourceTask: record.sourceTask,
				claimedTaskOnPeerInstance: {
					workspaceId: record.target.workspaceId,
					taskId: record.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
				},
				terminalKind: sentTerminalKind,
				observedAtEpochMs: sentObservedAtEpochMs,
				...(sync.closureOutcome !== null ? { closureOutcome: sync.closureOutcome } : {}),
				...(sync.closureReason !== null ? { closureReason: sync.closureReason } : {}),
				...(sync.closedAtEpochMs !== null ? { closedAtEpochMs: sync.closedAtEpochMs } : {}),
			});
			if (response.outcome === "synced" || response.outcome === "already_synced") {
				await update(record.claimId, (latest) => {
					// 防止并发乱序：若在途期间记录已更新为更高优先级的终态（例如 done 发出后紧接着被永久删除），
					// 绝不把更新后的 pending 终态误标为 synced。
					if (
						!latest.terminalStateSync ||
						latest.terminalStateSync.terminalKind !== sentTerminalKind ||
						latest.terminalStateSync.observedAtEpochMs !== sentObservedAtEpochMs
					) {
						return {};
					}
					return {
						terminalStateSync: {
							...latest.terminalStateSync,
							state: "synced",
							lastAttemptAtEpochMs: now(),
							syncedAtEpochMs: now(),
							message: response.movedSourceTombstoneToDone
								? "已同步终态并将来源旧卡墓碑移入 Done。"
								: "已同步终态至来源实例。",
						},
					};
				});
				return {
					claimId: record.claimId,
					targetTaskId: record.reservedTargetTaskId,
					sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
					outcome: response.outcome,
					message: response.movedSourceTombstoneToDone
						? "已同步终态并将来源旧卡墓碑移入 Done。"
						: "终态已同步至来源实例。",
				};
			}
			await update(record.claimId, (latest) => {
				if (
					!latest.terminalStateSync ||
					latest.terminalStateSync.terminalKind !== sentTerminalKind ||
					latest.terminalStateSync.observedAtEpochMs !== sentObservedAtEpochMs
				) {
					return {};
				}
				return {
					terminalStateSync: {
						...latest.terminalStateSync,
						state: response.outcome === "not_found" ? "stopped" : "pending",
						lastAttemptAtEpochMs: now(),
						message: response.message ?? `来源返回 ${response.outcome}。`,
					},
				};
			});
			return {
				claimId: record.claimId,
				targetTaskId: record.reservedTargetTaskId,
				sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				outcome: response.outcome,
				message: response.message ?? `来源返回 ${response.outcome}。`,
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await update(record.claimId, (latest) => {
				// 防止迟到的旧请求超时/断连错误把已推进的新终态或已同步终态回退为 pending。
				if (
					!latest.terminalStateSync ||
					latest.terminalStateSync.terminalKind !== sentTerminalKind ||
					latest.terminalStateSync.observedAtEpochMs !== sentObservedAtEpochMs ||
					latest.terminalStateSync.state === "synced"
				) {
					return {};
				}
				return {
					terminalStateSync: {
						...latest.terminalStateSync,
						state: "pending",
						lastAttemptAtEpochMs: now(),
						message: `来源暂不可达，待重连后自动补同步：${message}`,
					},
				};
			});
			return {
				claimId: record.claimId,
				targetTaskId: record.reservedTargetTaskId,
				sourcePeerInstanceId: record.sourcePeerInstance.persistentKanbanInstanceId,
				outcome: "deferred_unreachable",
				message: `来源暂不可达，待重连后自动补同步：${message}`,
			};
		}
	};

	const notifyClaimedTaskReachedTerminalState = async (input: {
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs: number;
		terminalKind: TaskPeerClaimedTaskTerminalKind;
		closureOutcome?: TaskClosureOutcome | null;
		closureReason?: string | null;
		closedAtEpochMs?: number | null;
	}): Promise<void> => {
		const records = await listPeerTaskClaimRecords();
		const matched = records.find(
			(record) =>
				record.phase === "active" &&
				record.target.workspaceId === input.workspaceId &&
				record.reservedTargetTaskId === input.taskId &&
				record.targetTaskIncarnationCreatedAtEpochMs === input.taskIncarnationCreatedAtEpochMs,
		);
		if (!matched) return;
		const updated = await update(matched.claimId, (latest) => {
			if (
				(latest.terminalStateSync?.terminalKind === "permanently_deleted" && input.terminalKind === "done") ||
				(latest.terminalStateSync?.state === "synced" &&
					latest.terminalStateSync.terminalKind === input.terminalKind)
			) {
				return {};
			}
			return {
				terminalStateSync: {
					state: "pending",
					terminalKind: input.terminalKind,
					observedAtEpochMs: now(),
					closureOutcome: input.closureOutcome ?? null,
					closureReason: input.closureReason ?? null,
					closedAtEpochMs: input.closedAtEpochMs ?? null,
					lastAttemptAtEpochMs: null,
					syncedAtEpochMs: null,
					message: null,
				},
			};
		});
		if (updated && updated.terminalStateSync?.state === "pending") {
			void syncTerminalStateForClaimRecord(updated).catch((error: unknown) =>
				deps.warn(`[peer-task-claim] 终态异步同步失败 claim=${updated.claimId} ${String(error)}`),
			);
		}
	};

	const syncTerminalStatesToSources = async (
		input: PeerTaskClaimSyncTerminalStatesToSourcesRequest = {},
	): Promise<PeerTaskClaimSyncTerminalStatesToSourcesResponse> => {
		const records = await listPeerTaskClaimRecords();
		const filtered = records.filter((record) => {
			if (record.phase !== "active" || record.targetTaskIncarnationCreatedAtEpochMs === null) return false;
			if (input.claimIds?.length && !input.claimIds.includes(record.claimId)) return false;
			if (
				input.sourcePeerInstanceId &&
				record.sourcePeerInstance.persistentKanbanInstanceId !== input.sourcePeerInstanceId
			) {
				return false;
			}
			return true;
		});
		const boardCache = new Map<string, Awaited<ReturnType<typeof loadWorkspaceBoardById>> | null>();
		const loadBoardCached = async (workspaceId: string) => {
			if (!boardCache.has(workspaceId)) {
				boardCache.set(workspaceId, await loadWorkspaceBoardById(workspaceId).catch(() => null));
			}
			return boardCache.get(workspaceId) ?? null;
		};
		const results: PeerTaskClaimSyncTerminalStatesToSourcesResponse["results"] = [];
		for (const record of filtered) {
			let current = record;
			if (current.terminalStateSync?.state === "synced") {
				if (input.claimIds?.length) {
					results.push({
						claimId: current.claimId,
						targetTaskId: current.reservedTargetTaskId,
						sourcePeerInstanceId: current.sourcePeerInstance.persistentKanbanInstanceId,
						outcome: "already_synced",
						message: "终态已同步至来源实例。",
					});
				}
				continue;
			}
			if (!current.terminalStateSync) {
				// 扫描历史已结案或已删除的认领卡（如 9ab17 / 1af11），自动发现并追补同步。
				const board = await loadBoardCached(current.target.workspaceId);
				if (!board) continue;
				let foundColumn: RuntimeBoardColumnId | null = null;
				let foundCard: RuntimeBoardCard | null = null;
				for (const column of board.columns) {
					const candidate = column.cards.find(
						(item) =>
							item.id === current.reservedTargetTaskId &&
							item.createdAt === current.targetTaskIncarnationCreatedAtEpochMs,
					);
					if (candidate) {
						foundColumn = column.id;
						foundCard = candidate;
						break;
					}
				}
				if (foundColumn === "trash" && foundCard) {
					current =
						(await update(current.claimId, () => ({
							terminalStateSync: {
								state: "pending",
								terminalKind: "done",
								observedAtEpochMs: now(),
								closureOutcome: foundCard.taskClosureSummary?.details.outcome ?? null,
								closureReason: foundCard.taskClosureSummary?.details.reason ?? null,
								closedAtEpochMs: foundCard.taskClosureSummary?.recordedAtEpochMs ?? now(),
								lastAttemptAtEpochMs: null,
								syncedAtEpochMs: null,
								message: null,
							},
						}))) ?? current;
				} else if (!foundCard) {
					current =
						(await update(current.claimId, () => ({
							terminalStateSync: {
								state: "pending",
								terminalKind: "permanently_deleted",
								observedAtEpochMs: now(),
								closureOutcome: null,
								closureReason: null,
								closedAtEpochMs: null,
								lastAttemptAtEpochMs: null,
								syncedAtEpochMs: null,
								message: null,
							},
						}))) ?? current;
				} else {
					continue;
				}
			}
			results.push(await syncTerminalStateForClaimRecord(current));
		}
		return { results };
	};

	// ── 高保真离线冷导入（peerTaskClaim.importOfflineCapsule，策略 A）─────────────────────────
	// 进程内串行互斥，避免两个并发冷导入请求同时穿过幂等检查为同一胶囊建两张卡。
	let offlineCapsuleImportChain: Promise<unknown> = Promise.resolve();
	const runOfflineCapsuleImportSerially = async <T>(action: () => Promise<T>): Promise<T> => {
		const previous = offlineCapsuleImportChain;
		let release!: () => void;
		offlineCapsuleImportChain = new Promise<void>((resolveChain) => {
			release = resolveChain;
		});
		await previous.catch(() => undefined);
		try {
			return await action();
		} finally {
			release();
		}
	};

	const importOfflineCapsule = async (
		input: PeerTaskClaimImportOfflineCapsuleRequest,
		{ claimInitiator, ledgerActorEnvelope }: PeerTaskClaimStartInitiator,
		options: PeerTaskClaimStartOptions = {},
	): Promise<PeerTaskClaimImportOfflineCapsuleResponse> =>
		await runOfflineCapsuleImportSerially(async () => {
			if (input.keepSourceAgentPermissionMode && !input.agentPermissionModeAuthorization) {
				throw new PeerTaskClaimRequestError("保留来源卡更宽的权限档位需要本机用户明确授权：请附上授权原话与来源。");
			}

			// 1. 先预检胶囊：当本次导入需顺带登记新项目时先做零落盘完整校验，确保损坏/篡改胶囊绝不留下新登记项目；
			//    目标项目已登记时仅做轻量 manifest 预读，将全量流式校验合并到步骤 4 单遍执行。
			const previewed = input.targetWorkspaceId
				? await readTaskCapsuleManifestPreview({
						capsulePath: input.capsulePath,
						expectedManifestSha256: input.expectedManifestSha256,
					})
				: await verifyTaskCapsuleSource({
						capsulePath: input.capsulePath,
						expectedManifestSha256: input.expectedManifestSha256,
					});
			const capsuleManifest = previewed.manifest;

			// 2. 解析或显式登记目标项目，并核对来源与目标仓库身份（双端均配置 origin 时禁止误导入无关仓库）。
			const resolvedTarget = await resolveOrRegisterTargetWorkspaceForStart(input, options);
			const target = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(resolvedTarget.workspaceId);
			if (!target) {
				throw new PeerTaskClaimRequestError("目标项目没有在本机登记。请先显式登记目标项目再导入胶囊。");
			}
			if (
				capsuleManifest.transferMode === "git_worktree" &&
				input.allowDifferentTargetRepository !== true &&
				capsuleManifest.sourceProject.originUrlWithoutCredentials
			) {
				const targetOriginRes = await runGit(target.repoPath, ["config", "--get", "remote.origin.url"]);
				const targetOriginRaw = targetOriginRes.ok && targetOriginRes.stdout ? targetOriginRes.stdout.trim() : null;
				if (targetOriginRaw) {
					const normalizedSourceOrigin = normalizeGitRemoteUrlForRepositoryMatching(
						capsuleManifest.sourceProject.originUrlWithoutCredentials,
					);
					const normalizedTargetOrigin = normalizeGitRemoteUrlForRepositoryMatching(targetOriginRaw);
					if (
						normalizedSourceOrigin &&
						normalizedTargetOrigin &&
						normalizedSourceOrigin !== normalizedTargetOrigin
					) {
						throw new PeerTaskClaimRequestError(
							`目标仓库 origin（${normalizedTargetOrigin}）与胶囊来源仓库（${normalizedSourceOrigin}）不匹配，拒绝写入无关仓库（如确认要跨仓库导入请显式传 allowDifferentTargetRepository: true）。`,
						);
					}
				}
			}

			// 3. 严格幂等检查：
			// - 若显式指定了 claimId，命中已有记录时必须校验 capsuleId 与 targetWorkspaceId 一致，否则拒绝冲突复用；
			// - 仅对真正完成收口的记录（copied_as_independent_task / active）返回 reusedExistingImport: true。
			const existingRecords = await listPeerTaskClaimRecords();
			if (input.claimId) {
				let byClaimId = existingRecords.find((record) => record.claimId === input.claimId);
				if (byClaimId) {
					const sameCapsuleAndTarget =
						byClaimId.offlineCapsuleReconciliationContext?.capsuleId === capsuleManifest.capsuleId &&
						byClaimId.target.workspaceId === target.workspaceId;
					if (!sameCapsuleAndTarget) {
						throw new PeerTaskClaimRequestError(
							`指定的 claimId（${input.claimId}）已被另一份胶囊或另一个目标项目占用，拒绝复用。`,
						);
					}
					if (byClaimId.phase !== "copied_as_independent_task" && byClaimId.phase !== "active") {
						const healed = await healInterruptedOfflineCapsuleFinalizationIfCardAlreadyCopied(byClaimId);
						if (healed) byClaimId = healed;
					}
					if (
						(byClaimId.phase === "copied_as_independent_task" || byClaimId.phase === "active") &&
						byClaimId.targetTaskIncarnationCreatedAtEpochMs !== null
					) {
						const existingHasMainDivergence = (byClaimId.sessionImport?.nativeConversationDivergences ?? []).some(
							(item) => item.isMainSession,
						);
						return {
							reusedExistingImport: true,
							claimId: byClaimId.claimId,
							capsuleId: capsuleManifest.capsuleId,
							manifestSha256: previewed.manifestSha256,
							targetWorkspaceId: byClaimId.target.workspaceId,
							targetTaskId: byClaimId.reservedTargetTaskId,
							targetTaskIncarnationCreatedAtEpochMs: byClaimId.targetTaskIncarnationCreatedAtEpochMs,
							restoredBoardColumnId: byClaimId.manifest?.boardColumnId ?? capsuleManifest.boardColumnId,
							mainSessionContinuation: existingHasMainDivergence
								? null
								: (byClaimId.sessionImport?.mainSessionContinuation ?? null),
							nativeConversationDivergences: byClaimId.sessionImport?.nativeConversationDivergences ?? [],
							notices: byClaimId.notices,
							record: byClaimId,
						};
					}
					throw new PeerTaskClaimRequestError(
						`指定的 claimId（${input.claimId}）处于未完成或已结束状态（${byClaimId.phase}），请换用新的 claimId 重试。`,
					);
				}
			}
			let existingByCapsule = existingRecords.find(
				(record) =>
					(record.phase === "copied_as_independent_task" || record.phase === "active") &&
					record.targetTaskIncarnationCreatedAtEpochMs !== null &&
					record.offlineCapsuleReconciliationContext?.capsuleId === capsuleManifest.capsuleId &&
					record.target.workspaceId === target.workspaceId,
			);
			if (!existingByCapsule) {
				const sameCapsuleCandidates = existingRecords.filter(
					(record) =>
						record.offlineCapsuleReconciliationContext?.capsuleId === capsuleManifest.capsuleId &&
						record.target.workspaceId === target.workspaceId,
				);
				for (const candidate of sameCapsuleCandidates) {
					const healed = await healInterruptedOfflineCapsuleFinalizationIfCardAlreadyCopied(candidate);
					if (healed) {
						existingByCapsule = healed;
						break;
					}
				}
			}
			if (existingByCapsule && existingByCapsule.targetTaskIncarnationCreatedAtEpochMs !== null) {
				const existingHasMainDivergence = (
					existingByCapsule.sessionImport?.nativeConversationDivergences ?? []
				).some((item) => item.isMainSession);
				return {
					reusedExistingImport: true,
					claimId: existingByCapsule.claimId,
					capsuleId: capsuleManifest.capsuleId,
					manifestSha256: previewed.manifestSha256,
					targetWorkspaceId: existingByCapsule.target.workspaceId,
					targetTaskId: existingByCapsule.reservedTargetTaskId,
					targetTaskIncarnationCreatedAtEpochMs: existingByCapsule.targetTaskIncarnationCreatedAtEpochMs,
					restoredBoardColumnId: existingByCapsule.manifest?.boardColumnId ?? capsuleManifest.boardColumnId,
					mainSessionContinuation: existingHasMainDivergence
						? null
						: (existingByCapsule.sessionImport?.mainSessionContinuation ?? null),
					nativeConversationDivergences: existingByCapsule.sessionImport?.nativeConversationDivergences ?? [],
					notices: existingByCapsule.notices,
					record: existingByCapsule,
				};
			}

			const claimId = input.claimId ?? randomUUID();
			const board = await loadWorkspaceBoardById(target.workspaceId);
			const reservedTargetTaskId =
				(await allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
					requestingWorkspaceId: target.workspaceId,
					preferredTaskIds: [capsuleManifest.sourceTask.taskId],
				})) ??
				(board.columns.some((column) => column.cards.some((card) => card.id === capsuleManifest.sourceTask.taskId))
					? createUniqueTaskId(
							new Set(board.columns.flatMap((column) => column.cards.map((card) => card.id))),
							() => randomUUID(),
						)
					: capsuleManifest.sourceTask.taskId);

			// 4. 单遍完整流式校验并落位全部已校验 blob（SHA-256 / 2 GiB 明文硬上限 / 凭据排除 / git bundle 拓扑），
			//    避免对接近 2 GiB 的胶囊重复扫两遍；若中途校验失败立即清理暂存材料。
			let preVerified: Awaited<ReturnType<typeof verifyAndStageTaskCapsuleBlobsIntoClaimStore>>;
			try {
				preVerified = await verifyAndStageTaskCapsuleBlobsIntoClaimStore({
					capsulePath: input.capsulePath,
					claimId,
					expectedManifestSha256: previewed.manifestSha256,
					targetRepositoryPath: target.repoPath,
				});
			} catch (error) {
				await removePeerTaskClaimMaterial(claimId).catch(() => undefined);
				throw error;
			}

			// 4. 若胶囊携带离线创始来源快照，离线换算到本机命名空间（无需连源机 RPC）。
			let offlineCreationOrigin: PeerTaskClaimSourceTaskCreationOrigin | null = null;
			const creationOriginBlob = capsuleManifest.blobs.find(
				(blob) => blob.kind === "side_store_snapshot" && blob.label === TASK_CREATION_ORIGIN_SNAPSHOT_LABEL,
			);
			if (creationOriginBlob) {
				try {
					const rawOrigin = JSON.parse(
						(await readPeerTaskClaimMaterialBlob(claimId, creationOriginBlob.sha256)).toString("utf8"),
					);
					const parsedOrigin = taskCreationOriginSchema.safeParse(rawOrigin);
					if (parsedOrigin.success && parsedOrigin.data.recordState !== "unavailable") {
						const localPersistentKanbanInstanceId = deps.readLocalPersistentKanbanInstanceId
							? await deps.readLocalPersistentKanbanInstanceId()
							: (await readOrCreatePersistentKanbanInstanceIdentity()).persistentKanbanInstanceId;
						const converted = taskCreationOriginSchema.parse(
							buildTaskCreationOriginSnapshotForClaimImportFromDirectSourceKanbanInstanceRead(
								parsedOrigin.data,
								{
									sourcePersistentKanbanInstanceId: capsuleManifest.sourceInstance.persistentKanbanInstanceId,
									localPersistentKanbanInstanceId,
								},
							),
						);
						offlineCreationOrigin = {
							readState: "read",
							readAtEpochMs: now(),
							importedTaskCreationOriginSnapshot: converted,
						};
					}
				} catch {
					// 离线创始来源解析失败不阻断冷导入。
				}
			}

			// 5. 将 TaskCapsuleV1Manifest 投影为标准 PeerTaskReleaseMaterialManifest 以复用完整物化/会话/侧存储管线。
			const projectedManifest: PeerTaskReleaseMaterialManifest = {
				schemaVersion: 1,
				claimId,
				sourceTask: capsuleManifest.sourceTask,
				frozenAtEpochMs: capsuleManifest.capturedAtEpochMs,
				boardColumnId: capsuleManifest.boardColumnId,
				git: capsuleManifest.git,
				blobs: capsuleManifest.blobs.map((blob) => ({
					sha256: blob.sha256,
					byteLength: blob.byteLength,
					kind: blob.kind,
					...(blob.label ? { label: blob.label } : {}),
					...(blob.sharedLabels ? { sharedLabels: blob.sharedLabels } : {}),
				})),
				notices: capsuleManifest.notices,
			};
			const projectedManifestSha256 = computePeerTaskReleaseManifestSha256(projectedManifest);
			const verifiedBlobSha256s = [...new Set(projectedManifest.blobs.map((blob) => blob.sha256))];

			const timestamp = now();
			const initialRecord: PeerTaskClaimRecord = {
				schemaVersion: 1,
				claimId,
				createdAtEpochMs: timestamp,
				updatedAtEpochMs: timestamp,
				sourcePeerInstance: capsuleManifest.sourceInstance,
				sourceTask: capsuleManifest.sourceTask,
				sourceTaskTitle: capsuleManifest.sourceTaskTitle,
				target: { workspaceId: target.workspaceId, workspacePath: target.repoPath },
				reservedTargetTaskId,
				busyStrategy: "wait_until_ready",
				transferMode: capsuleManifest.transferMode,
				batchId: null,
				sourceSupportsBinaryMaterialStream: false,
				sourceSupportsCompressedPortableArchive: true,
				claimInitiator,
				keepSourceAgentPermissionMode: input.keepSourceAgentPermissionMode,
				agentPermissionModeAuthorization: input.agentPermissionModeAuthorization ?? null,
				phase: "material_fetched",
				sourceObservedPhase: "unknown",
				sourceWaitingFor: null,
				manifest: projectedManifest,
				manifestSha256: projectedManifestSha256,
				verifiedBlobSha256s,
				targetTaskIncarnationCreatedAtEpochMs: null,
				readbackEvidence: null,
				commitFirstSentAtEpochMs: null,
				activatedAtEpochMs: null,
				sourceAcknowledgedAtEpochMs: null,
				rejectionBlockers: [],
				notices: capsuleManifest.notices,
				lastError: null,
				outcome: null,
				custodianRuntimeProcessInstanceId: null,
				createdLocalBranchName: null,
				sessionImport: null,
				sideStoreImport: null,
				sourceRelationNeighborhoodSnapshotState: null,
				copyAsIndependentTaskRequest: null,
				claimInitiatorLedgerActorEnvelope: ledgerActorEnvelope,
				sourceTaskCreationOrigin: offlineCreationOrigin,
				creationOriginImportEventRecordedAtEpochMs: null,
				copyReconciliation: null,
				sourceAssertedRelationImportSettledAtEpochMs: null,
				offlineCapsuleReconciliationContext: {
					capsuleId: capsuleManifest.capsuleId,
					capturedAtEpochMs: capsuleManifest.capturedAtEpochMs,
					expectedSourceBoardColumnId: capsuleManifest.reconciliationBaseline.sourceBoardColumnId,
					expectedSourceCardUpdatedAtEpochMs: capsuleManifest.reconciliationBaseline.sourceCardUpdatedAtEpochMs,
					expectedSourceGitTrees: capsuleManifest.git
						? {
								headCommit: capsuleManifest.git.headCommit,
								indexTree: capsuleManifest.git.indexTree,
								worktreeTree: capsuleManifest.git.worktreeTree,
							}
						: null,
					expectedSourceSideStoreFingerprints: capsuleManifest.reconciliationBaseline.sideStoreContentFingerprints,
				},
				capsuleTimestampsSnapshot: capsuleManifest.timestamps,
				terminalStateSync: null,
			};
			await mutatePeerTaskClaimRecord(claimId, () => ({ next: initialRecord, result: undefined }));

			try {
				// 6. 中间态先以 awaiting_source_release 强围栏落入原 boardColumnId，物化工作树（Done / card_only 跳过）。
				const materialized = await materialize(initialRecord);
				if (materialized.targetTaskIncarnationCreatedAtEpochMs === null) {
					throw new PeerTaskClaimMaterializationError("离线冷导入物化后缺少本机卡代次。");
				}
				// 7. 强制开启 restorationContinuationGuardState 导入会话摘要，并导入全部附属存储/Plan/Scratch；绝不自动启动 Agent。
				const withSessions = await importSessionsBeforeActivation(materialized, {
					armRestorationContinuationGuardOnImportedSummaries: true,
				});
				const withContent = await importSideStoresBeforeActivation(withSessions);

				const isDoneArchive = capsuleManifest.boardColumnId === "trash";
				const shouldWatchSource = input.enableSourceReconciliation !== false && !isDoneArchive;
				const reconciliationState = shouldWatchSource ? "watching" : "stopped";
				const reconciliationMessage = isDoneArchive
					? "Done 只读归档离线导入完成。"
					: shouldWatchSource
						? "离线胶囊冷导入完成（策略 A）：可立即手动继续执行，后台等待源设备重连后自动核验合龙。"
						: "离线胶囊冷导入完成（已按请求关闭后台源设备合龙）。";

				await writeTaskCardPeerInstanceOwnershipTransfer({
					workspaceId: withContent.target.workspaceId,
					workspacePath: withContent.target.workspacePath,
					taskId: withContent.reservedTargetTaskId,
					taskIncarnationCreatedAtEpochMs: materialized.targetTaskIncarnationCreatedAtEpochMs,
					expectedClaimIdBeforeWrite: claimId,
					nextTransfer: copiedTransferOf(withContent, {
						state: reconciliationState,
						changedAtEpochMs: now(),
						message: reconciliationMessage,
						sourceAbortReason: null,
					}),
					intent: intentFor("peer_instance_task_claim_imported_from_offline_capsule"),
				});

				const firstCheckDelayMs = shouldWatchSource ? nextCopyReconciliationDelay(claimId) : null;
				const mergedNotices: PeerTaskReleaseNotice[] = [
					...withContent.notices,
					...(withContent.sessionImport?.notices ?? []),
					...(withContent.sideStoreImport?.notices ?? []),
				];
				const finalized =
					(await update(claimId, () => ({
						phase: "copied_as_independent_task",
						notices: mergedNotices,
						outcome: {
							code: "copied_without_source_release_evidence",
							message: reconciliationMessage,
						},
						lastError: null,
						custodianRuntimeProcessInstanceId: null,
						copyReconciliation: {
							state: reconciliationState,
							startedAtEpochMs: now(),
							lastCheckedAtEpochMs: null,
							nextCheckAtEpochMs: firstCheckDelayMs !== null ? now() + firstCheckDelayMs : null,
							consecutiveNotFoundCount: 0,
							lastObservedSourcePhase: "unknown",
							message: reconciliationMessage,
							settledAtEpochMs: shouldWatchSource ? null : now(),
							stopRequest: null,
						},
					}))) ?? withContent;

				broadcastTarget(finalized);
				await removePeerTaskClaimMaterial(claimId).catch(() => undefined);
				if (finalized.sourceTaskCreationOrigin?.readState === "read") {
					await recordCreationOriginImport(finalized).catch(() => undefined);
				}
				if (firstCheckDelayMs !== null && isPeerTaskClaimRecordAwaitingCopyReconciliation(finalized)) {
					scheduleJobResume(claimId, firstCheckDelayMs);
				}

				const hasMainDivergence = (finalized.sessionImport?.nativeConversationDivergences ?? []).some(
					(item) => item.isMainSession,
				);
				return {
					reusedExistingImport: false,
					claimId: finalized.claimId,
					capsuleId: capsuleManifest.capsuleId,
					manifestSha256: preVerified.manifestSha256,
					targetWorkspaceId: finalized.target.workspaceId,
					targetTaskId: finalized.reservedTargetTaskId,
					targetTaskIncarnationCreatedAtEpochMs: materialized.targetTaskIncarnationCreatedAtEpochMs,
					restoredBoardColumnId: capsuleManifest.boardColumnId,
					mainSessionContinuation: hasMainDivergence
						? null
						: (finalized.sessionImport?.mainSessionContinuation ?? null),
					nativeConversationDivergences: finalized.sessionImport?.nativeConversationDivergences ?? [],
					notices: finalized.notices,
					record: finalized,
				};
			} catch (error) {
				// 导入中途失败：彻底回滚已落盘的半成品卡、工作树与材料缓存，确保不留脏现场。
				const latestOnFailure = (await readPeerTaskClaimRecord(claimId)) ?? initialRecord;
				await settleAsDiscarded(
					latestOnFailure,
					"materialization_failed",
					`离线胶囊冷导入失败并已回滚：${error instanceof Error ? error.message : String(error)}`,
				).catch(() => undefined);
				throw error;
			}
		});

	// 来源实例状态从非 reachable 转为 reachable 时由 runtime 状态源立即唤醒：
	// 1. 立即执行等待该源机的 watching 对账（含离线胶囊重连合龙），不等最长 5 分钟退避；
	// 2. 立即补发该源机下待同步的 B→A 墓碑终态通知。
	const notifyPeerInstanceBecameReachable = (peerInstanceId: string): void => {
		if (closed) return;
		void (async () => {
			const records = await listPeerTaskClaimRecords();
			for (const record of records) {
				if (record.sourcePeerInstance.persistentKanbanInstanceId !== peerInstanceId) continue;
				if (isPeerTaskClaimRecordAwaitingCopyReconciliation(record)) {
					const pendingTimer = resumeTimersByClaimId.get(record.claimId);
					if (pendingTimer) {
						clearTimeout(pendingTimer.timer);
						resumeTimersByClaimId.delete(record.claimId);
					}
					startJob(record.claimId);
				}
				if (record.phase === "active" && record.terminalStateSync?.state === "pending") {
					void syncTerminalStateForClaimRecord(record).catch(() => undefined);
				}
			}
		})().catch(() => undefined);
	};

	// 整项目认领的候选：读来源项目的看板（read 档即可），按列与卡片状态初筛；能不能迁出由预检判。
	const listClaimableSourceTasks = async (input: {
		sourcePeerInstanceId: string;
		sourceWorkspaceId: string;
		includeDoneTasks?: boolean;
	}) => {
		await resolveSourcePeer(input.sourcePeerInstanceId);
		const client = await clientFor(input.sourcePeerInstanceId, input.sourceWorkspaceId, 30_000);
		const state = await client.workspace.getState.query();
		const tasks: Array<{ taskId: string; title: string | null; boardColumnId: string }> = [];
		for (const column of state.board.columns) {
			if (column.id === "trash" && !input.includeDoneTasks) continue;
			for (const card of column.cards) {
				if (card.taskShelvingState?.isShelved) continue;
				const transfer = card.taskPeerInstanceOwnershipTransfer;
				if (transfer?.role === "releasing_to_peer_instance") continue;
				if (transfer?.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
					continue;
				tasks.push({ taskId: card.id, title: card.title ?? null, boardColumnId: column.id });
			}
		}
		return {
			tasks: tasks.slice(0, MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE),
			truncated: tasks.length > MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE,
		};
	};

	const readSourceRelationNeighborhoodSnapshot = async (claimId: string) => {
		const record = await readPeerTaskClaimRecord(claimId);
		if (!record || record.sourceRelationNeighborhoodSnapshotState === null)
			return { state: "not_captured" as const, snapshot: null };
		if (record.sourceRelationNeighborhoodSnapshotState === "unreadable")
			return { state: "unreadable" as const, snapshot: null };
		const snapshot = await readPeerTaskClaimSourceRelationNeighborhoodSnapshot(claimId).catch(() => null);
		return snapshot ? { state: "stored" as const, snapshot } : { state: "unreadable" as const, snapshot: null };
	};

	const recoverPending = async () => {
		const sourceInstanceIdsWithUnsettledRelationImport = new Set<string>();
		for (const record of await listPeerTaskClaimRecords()) {
			if (record.phase === "active" && record.sourceAssertedRelationImportSettledAtEpochMs === null)
				sourceInstanceIdsWithUnsettledRelationImport.add(record.sourcePeerInstance.persistentKanbanInstanceId);
			if (peerTaskClaimRecordNeedsJob(record)) startJob(record.claimId);
			if (isPeerTaskClaimRecordSettled(record)) {
				if (record.phase === "active" || record.phase === "copied_as_independent_task")
					void settleCreationOriginImport(record).catch(() => undefined);
				if (record.phase === "active" && record.sourceAcknowledgedAtEpochMs === null)
					void acknowledgeSource(record);
				if (record.phase === "active" && record.terminalStateSync?.state === "pending")
					void syncTerminalStateForClaimRecord(record).catch(() => undefined);
			}
		}
		for (const sourcePersistentKanbanInstanceId of sourceInstanceIdsWithUnsettledRelationImport)
			void sourceAssertedRelationImporter.schedule(sourcePersistentKanbanInstanceId);
	};

	const exportTaskCapsule = async (
		input: PeerTaskClaimExportTaskCapsuleRequest,
	): Promise<PeerTaskClaimExportTaskCapsuleResponse> => {
		const target = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(input.workspaceId);
		if (!target) {
			throw new PeerTaskClaimRequestError(`项目 ${input.workspaceId} 未在本机登记，无法导出任务胶囊。`);
		}
		const exported = await exportTaskCapsuleV1({
			workspaceId: target.workspaceId,
			workspacePath: target.repoPath,
			taskId: input.taskId,
			outputPath: input.outputPath,
			carrierFormat: input.carrierFormat,
			prerequisiteHaveCommits: input.prerequisiteHaveCommits,
			allowDoneArchive: input.allowDoneArchive,
			harnessPortabilityRegistry: harnessRegistry,
			sideStoreTransfers: deps.sideStoreTransfers,
			collectTaskMainSessionHandoverMaterial: deps.collectTaskMainSessionHandoverMaterial,
			readSourceTaskRelationNeighborhood: deps.readSourceTaskRelationNeighborhood,
			readSourceTaskCreationOrigin: deps.readSourceTaskCreationOrigin,
			now,
		});
		return {
			outputPath: exported.outputPath,
			carrierFormat: exported.carrierFormat,
			manifestSha256: exported.manifestSha256,
			manifest: exported.manifest,
		};
	};

	let stopListeningForPeerReachability: (() => void) | null = null;

	const startRecovery = () => {
		stopListeningForRevocations = onPeerKanbanInstanceAccessTokenRejected((persistentKanbanInstanceId) => {
			revocationGenerationByPeerInstanceId.set(
				persistentKanbanInstanceId,
				(revocationGenerationByPeerInstanceId.get(persistentKanbanInstanceId) ?? 0) + 1,
			);
			for (const key of [...batchedSourceReleaseStatusesByKey.keys()])
				if (key.startsWith(`${persistentKanbanInstanceId}\u0000`)) batchedSourceReleaseStatusesByKey.delete(key);
		});
		stopListeningForPeerReachability = registerPeerInstanceBecameReachableListener((persistentKanbanInstanceId) => {
			notifyPeerInstanceBecameReachable(persistentKanbanInstanceId);
		});
		void recoverPending().catch((error: unknown) => deps.warn(`[peer-task-claim] 启动恢复失败：${String(error)}`));
	};

	const close = async () => {
		closed = true;
		for (const wake of [...wakeSleepingJobs]) wake();
		for (const { timer } of resumeTimersByClaimId.values()) clearTimeout(timer);
		resumeTimersByClaimId.clear();
		stopListeningForRevocations?.();
		stopListeningForPeerReachability?.();
		stopListeningForPeerReachability = null;
		await Promise.allSettled([...jobsByClaimId.values()]);
		await sourceAssertedRelationImporter.close();
	};

	return {
		preview,
		start,
		listStatus,
		discard,
		copyAsIndependentTask,
		stopCopyReconciliation,
		readSourceRelationNeighborhoodSnapshot,
		listClaimableSourceTasks,
		exportTaskCapsule,
		importOfflineCapsule,
		notifyClaimedTaskReachedTerminalState,
		syncTerminalStatesToSources,
		notifyPeerInstanceBecameReachable,
		startRecovery,
		recoverPending,
		close,
		// 测试用：等某条认领的作业跑完当前这一轮。
		waitForJob: async (claimId: string) => await jobsByClaimId.get(claimId),
		resumeJob: startJob,
	};
}

export type PeerTaskClaimService = ReturnType<typeof createPeerTaskClaimService>;
