import { z } from "zod";
import { runtimeBoardColumnIdSchema } from "./api-contract";
import { agentConversationSessionIdentityKeySchema } from "./inter-work-unit-relation-ledger-event-contract";
import { webUiBoardMutationInitiatorSchema } from "./kanban-web-ui-page-load-request-origin-nonce";
import { persistentKanbanInstanceIdSchema } from "./peer-kanban-instance-access-contract";
import {
	peerInstanceDisplayReferenceSchema,
	peerInstanceTaskIncarnationReferenceSchema,
	peerTaskClaimIdSchema,
	peerTaskClaimInitiatorSchema,
	peerTaskClaimMainSessionContinuationSchema,
	peerTaskReleaseBusyStrategySchema,
	taskPeerClaimedTaskTerminalKindSchema,
} from "./peer-task-claim-contract";
import {
	peerTaskClaimReadbackEvidenceSchema,
	peerTaskReleaseBlockerSchema,
	peerTaskReleaseMaterialManifestSchema,
	peerTaskReleaseNoticeSchema,
	peerTaskReleasePreviewResponseSchema,
	peerTaskReleaseRecordPhaseSchema,
	peerTaskReleaseTransferModeSchema,
} from "./peer-task-claim-protocol-contract";
import {
	taskCapsuleCarrierFormatSchema,
	taskCapsuleTimestampsSchema,
	taskCapsuleV1ManifestSchema,
} from "./task-capsule-contract";
import { taskClosureOutcomeSchema } from "./task-closure-contract";
import { taskCreationOriginSchema } from "./task-creation-origin-contract";
import { getRelationNeighborhoodSummaryResponseSchema } from "./work-unit-relation-read-api-contract";

// 跨实例认领的来访实例侧（B）：本机认领作业的持久记录与本机接口。CLI 与界面都只调本机 runtime，
// 由 runtime 的作业去调所属实例；作业每一步都幂等，重启后从记录继续。
//
// 阶段：
// - preparing：记录已落盘（claimId 与预留的本机任务号），还没收到所属实例的受理；
// - awaiting_source_freeze：所属实例已受理，在等它停会话、冻结材料；
// - material_fetched：材料已按 sha 下载并核对；
// - materialized：本机卡（awaiting_source_release，被围栏）与工作树已落地，回读证据已算好；
// - commit_sent：已经把 commit 发出去过（发送之前先落这个阶段）；结果未知时只能对账，不能当作没发生；
// - active：观察到所属实例 released，本机卡已激活；
// - discarded：所属实例中止了迁出、用户在 commit 之前丢弃、或 commit 之前观察到撤权，本机物化已清理；
// - failed：所属实例拒绝受理（阻塞项、开关关闭……），本机什么都没建。

// 主会话 fallback 成全新会话时给新会话的交接要点：只放新会话从卡片与 CLI 读不到的事实，不复述卡片内容。
// 计划正文与最后一条 agent 回复取自来源主会话（冻结时由来源组装，有长度上限；旧版来源不带，为 null）。
export const PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_PLAN_TEXT_MAXIMUM_CHARACTERS = 16_000;
export const PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_LAST_AGENT_MESSAGE_MAXIMUM_CHARACTERS = 8_000;
export const peerTaskFreshMainSessionHandoverSchema = z.object({
	phaseGoalText: z.string().max(200).nullable(),
	recentProgressTexts: z.array(z.string().max(240)).max(5),
	untransferredItemTexts: z.array(z.string().max(400)).max(5),
	planText: z
		.string()
		.max(PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_PLAN_TEXT_MAXIMUM_CHARACTERS)
		.nullable()
		.default(null),
	lastAgentMessageText: z
		.string()
		.max(PEER_TASK_FRESH_MAIN_SESSION_HANDOVER_LAST_AGENT_MESSAGE_MAXIMUM_CHARACTERS)
		.nullable()
		.default(null),
});
export type PeerTaskFreshMainSessionHandover = z.infer<typeof peerTaskFreshMainSessionHandoverSchema>;

// 认领发起人的完整行动者解析（账本信封形状）。后台作业写「创始来源导入」事件时记在发起人名下：
// 发起人只进迁移来历，不顶替创建者（10d58）。读盘容忍：行动者按 passthrough 读。
export const peerTaskClaimInitiatorLedgerActorEnvelopeSchema = z.object({
	resolvedKanbanActor: z.object({ kanbanActorKind: z.string() }).passthrough(),
	actorNativeConversationSessionIdentity: agentConversationSessionIdentityKeySchema.nullable(),
	actorKanbanTaskConversationSessionId: z.string().nullable(),
	actorRepositoryIdentityAtEventTime: z.object({ workspaceId: z.string(), repositoryPath: z.string() }).nullable(),
	invokingKanbanCliCodeVersion: z.string().nullable(),
});
export type PeerTaskClaimInitiatorLedgerActorEnvelope = z.infer<typeof peerTaskClaimInitiatorLedgerActorEnvelopeSchema>;

// 来源卡的创始来源：材料下载完后直连来源读一次（workUnit.getTaskCreationOrigin），换算到本机命名空间后存下。
// 读不到只记原因，不拦认领；导入事件据此写「未记录」以外的创始来源。
export const peerTaskClaimSourceTaskCreationOriginSchema = z.discriminatedUnion("readState", [
	z.object({
		readState: z.literal("read"),
		readAtEpochMs: z.number().int().nonnegative(),
		importedTaskCreationOriginSnapshot: taskCreationOriginSchema,
	}),
	z.object({
		readState: z.literal("unavailable"),
		readAtEpochMs: z.number().int().nonnegative(),
		unavailableReason: z.string(),
		// 读取失败（网络、超时、来源账本暂不可读）可以重读：激活与启动恢复时来源多半可达，再读一次，有上限。
		// 来源给出本机不认识的格式时不重读。
		retryable: z.boolean().default(false),
		readAttemptCount: z.number().int().positive().default(1),
	}),
]);
export type PeerTaskClaimSourceTaskCreationOrigin = z.infer<typeof peerTaskClaimSourceTaskCreationOriginSchema>;

// 来源卡在冻结那一刻的一度关系邻域（只读）。引用都在来源实例的命名空间里；记录型关系不据此在本机重建，
// 两端都认领到本机的已生效断言型关系由 M9 的导入器经写入方路径 peer_instance_claim_import 重建。
export const peerTaskClaimSourceRelationNeighborhoodSnapshotSchema = getRelationNeighborhoodSummaryResponseSchema
	.pick({
		subjectWorkUnit: true,
		recordedRelations: true,
		assertedRelations: true,
		neighborWorkUnits: true,
		renderedNeighborhoodSummaryText: true,
	})
	.extend({ capturedAtEpochMs: z.number().int().nonnegative() });
export type PeerTaskClaimSourceRelationNeighborhoodSnapshot = z.infer<
	typeof peerTaskClaimSourceRelationNeighborhoodSnapshotSchema
>;

export const peerTaskClaimPhaseSchema = z.enum([
	"preparing",
	"awaiting_source_freeze",
	"material_fetched",
	"materialized",
	"commit_sent",
	"active",
	"discarded",
	"failed",
	// 来源永久不可用时，本机用户明确选择把已物化的卡复制为独立新任务（没有来源迁出证据，不算激活）。
	"copied_as_independent_task",
]);
export type PeerTaskClaimPhase = z.infer<typeof peerTaskClaimPhaseSchema>;

export const peerTaskClaimOutcomeCodeSchema = z.enum([
	"activated",
	"rejected_by_source",
	"source_aborted",
	"discarded_by_user",
	"source_access_revoked_before_commit",
	"materialization_failed",
	"copied_without_source_release_evidence",
	// 复制为独立新任务之后，与来源重连时对账确认来源已迁出：复制卡转为正常认领。
	"reconciled_after_copy",
]);

// 复制为独立新任务之后与来源的对账（见卡片上的 sourceReconciliation）。upgraded_to_claim 时记录的阶段同时改为 active。
export const peerTaskClaimCopyReconciliationSchema = z.object({
	state: z.enum(["watching", "upgraded_to_claim", "diverged", "stopped"]),
	startedAtEpochMs: z.number().int().nonnegative(),
	lastCheckedAtEpochMs: z.number().int().nonnegative().nullable(),
	// 下一次计划对账的时刻（只给人看；runtime 重启后按退避重新排）。
	nextCheckAtEpochMs: z.number().int().nonnegative().nullable(),
	// 来源连续几次报告找不到这次认领：到上限才停止对账（一次找不到可能只是来源刚重启、grant 换过）。
	consecutiveNotFoundCount: z.number().int().nonnegative(),
	lastObservedSourcePhase: peerTaskReleaseRecordPhaseSchema.or(z.enum(["unknown", "unreachable"])),
	message: z.string().nullable(),
	settledAtEpochMs: z.number().int().nonnegative().nullable(),
	// 本机用户或 agent 主动停止对账时的来历：停止之后来源会被请求解除围栏，两边各自可执行，须有授权并记下发起者。
	stopRequest: z
		.object({
			requestedAtEpochMs: z.number().int().nonnegative(),
			initiator: peerTaskClaimInitiatorSchema,
			authorization: z.object({ userQuote: z.string().min(1), sourceReference: z.string().min(1) }),
		})
		.nullable()
		.default(null),
});
export type PeerTaskClaimCopyReconciliation = z.infer<typeof peerTaskClaimCopyReconciliationSchema>;

export const peerTaskClaimNativeConversationDivergenceDetailSchema = z.object({
	nativeSessionId: z.string().min(1),
	reason: z.string().min(1),
	detail: z.string().min(1),
});
export type PeerTaskClaimNativeConversationDivergenceDetail = z.infer<
	typeof peerTaskClaimNativeConversationDivergenceDetailSchema
>;

export const peerTaskClaimNativeConversationDivergenceSchema = z.object({
	taskConversationSessionId: z.string().min(1),
	agentId: z.string().min(1),
	nativeSessionId: z.string().min(1),
	isMainSession: z.boolean(),
	summaryMessage: z.string().min(1),
	divergences: z.array(peerTaskClaimNativeConversationDivergenceDetailSchema).min(1),
});
export type PeerTaskClaimNativeConversationDivergence = z.infer<typeof peerTaskClaimNativeConversationDivergenceSchema>;

export const peerTaskClaimOfflineCapsuleReconciliationContextSchema = z
	.object({
		capsuleId: z.string().uuid(),
		capturedAtEpochMs: z.number().int().nonnegative(),
		expectedSourceBoardColumnId: runtimeBoardColumnIdSchema,
		expectedSourceCardUpdatedAtEpochMs: z.number().int().nonnegative(),
		expectedSourceGitTrees: z
			.object({
				headCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
				indexTree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
				worktreeTree: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
			})
			.nullable(),
		expectedSourceSideStoreFingerprints: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/u)).default({}),
	})
	.strip();
export type PeerTaskClaimOfflineCapsuleReconciliationContext = z.infer<
	typeof peerTaskClaimOfflineCapsuleReconciliationContextSchema
>;

export const peerTaskClaimTerminalStateSyncSchema = z
	.object({
		state: z.enum(["pending", "synced", "unsupported_by_source", "stopped"]),
		terminalKind: taskPeerClaimedTaskTerminalKindSchema,
		observedAtEpochMs: z.number().int().nonnegative(),
		closureOutcome: taskClosureOutcomeSchema.nullable().default(null),
		closureReason: z.string().nullable().default(null),
		closedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
		lastAttemptAtEpochMs: z.number().int().nonnegative().nullable().default(null),
		syncedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
		message: z.string().nullable().default(null),
	})
	.strip();
export type PeerTaskClaimTerminalStateSync = z.infer<typeof peerTaskClaimTerminalStateSyncSchema>;

export const peerTaskClaimRecordSchema = z.object({
	schemaVersion: z.literal(1),
	claimId: peerTaskClaimIdSchema,
	createdAtEpochMs: z.number().int().nonnegative(),
	updatedAtEpochMs: z.number().int().nonnegative(),
	sourcePeerInstance: peerInstanceDisplayReferenceSchema,
	sourceTask: peerInstanceTaskIncarnationReferenceSchema,
	sourceTaskTitle: z.string().nullable(),
	target: z.object({ workspaceId: z.string().min(1), workspacePath: z.string().min(1) }),
	reservedTargetTaskId: z.string().min(1),
	busyStrategy: peerTaskReleaseBusyStrategySchema,
	// 只迁卡片（来源卡没有工作树也没有会话）或完整迁移；旧记录都是完整迁移。
	transferMode: peerTaskReleaseTransferModeSchema.default("git_worktree"),
	// 一次发起的多张卡（同一来源项目）共用的批 ID：来源为整批打一个共享 bundle，本机按 sha 去重下载。旧记录没有。
	batchId: z.string().nullable().default(null),
	// 来源预检声明支持二进制 HTTP 流式材料传输（旧记录缺省为 false，回退 tRPC 分块）。
	sourceSupportsBinaryMaterialStream: z.boolean().default(false),
	// 来源预检声明支持 v2 单遍压缩归档与同原生 UUID 去重（旧记录缺省为 false）。
	sourceSupportsCompressedPortableArchive: z.boolean().default(false),
	claimInitiator: peerTaskClaimInitiatorSchema,
	// 来源卡的权限档位比本机默认宽时，是否保留（须本机用户明确授权）；否则收紧到本机默认档。
	keepSourceAgentPermissionMode: z.boolean(),
	agentPermissionModeAuthorization: z
		.object({ userQuote: z.string().min(1), sourceReference: z.string().min(1) })
		.nullable(),
	phase: peerTaskClaimPhaseSchema,
	sourceObservedPhase: peerTaskReleaseRecordPhaseSchema.or(z.literal("unknown")),
	sourceWaitingFor: z.string().nullable(),
	manifest: peerTaskReleaseMaterialManifestSchema.nullable(),
	manifestSha256: z.string().nullable(),
	verifiedBlobSha256s: z.array(z.string()),
	targetTaskIncarnationCreatedAtEpochMs: z.number().int().nonnegative().nullable(),
	readbackEvidence: peerTaskClaimReadbackEvidenceSchema.nullable(),
	commitFirstSentAtEpochMs: z.number().int().nonnegative().nullable(),
	activatedAtEpochMs: z.number().int().nonnegative().nullable(),
	sourceAcknowledgedAtEpochMs: z.number().int().nonnegative().nullable(),
	rejectionBlockers: z.array(peerTaskReleaseBlockerSchema),
	notices: z.array(peerTaskReleaseNoticeSchema),
	lastError: z
		.object({ message: z.string(), atEpochMs: z.number().int().nonnegative(), retrying: z.boolean() })
		.nullable(),
	outcome: z.object({ code: peerTaskClaimOutcomeCodeSchema, message: z.string() }).nullable(),
	// 驱动作业的 runtime 进程：共享数据根的两个进程（dev 与常驻）不会同时恢复同一条认领。
	custodianRuntimeProcessInstanceId: z.string().nullable(),
	// 物化时在本机新建的命名分支（来源 HEAD 在命名分支上、本机又没有同名分支时才建）：丢弃认领时一并删掉。
	createdLocalBranchName: z.string().nullable().default(null),
	// 激活时导入会话（原生对话与会话摘要）的结果；A 确认迁出之后才导入，撤权丢弃时不需要清理本机原生存储。
	sessionImport: z
		.object({
			completedAtEpochMs: z.number().int().nonnegative(),
			mainSessionContinuation: peerTaskClaimMainSessionContinuationSchema,
			notices: z.array(peerTaskReleaseNoticeSchema),
			// 主会话 fallback 成全新会话时交给新会话的要点（随启动说明注入）；原生续接或没有会话时为 null。
			freshMainSessionHandover: peerTaskFreshMainSessionHandoverSchema.nullable().default(null),
			// 来源会话 ID → 本机会话 ID：附属存储导入按它改写会话引用（旧记录没有时按「主会话随卡、其余不变」）。
			targetSessionIdBySourceSessionId: z.record(z.string(), z.string()).default({}),
			// 原生对话迁过来了的本机会话：只有它们的历史里有来源的轮次与消息，turn 锚与草稿的已用证据才保留。
			nativelyContinuedTargetSessionIds: z.array(z.string()).default([]),
			// 本机既有同 UUID 原生对话与传入版本存在真实分叉时的结构化摘要（供控制面展示或交 Agent 分析，不静默降级）。
			nativeConversationDivergences: z.array(peerTaskClaimNativeConversationDivergenceSchema).default([]),
		})
		.nullable()
		.default(null),
	// 附属存储（prompts、可视化、findings、部署后验证定义、commit provenance）的导入进度：逐个存储打完成标记，
	// 重启后从没做完的继续；全部做完后写 completedAtEpochMs。导不进去的只进提示，不拦激活。
	sideStoreImport: z
		.object({
			completedStoreNames: z.array(z.string()),
			notices: z.array(peerTaskReleaseNoticeSchema),
			completedAtEpochMs: z.number().int().nonnegative().nullable(),
		})
		.nullable()
		.default(null),
	// 来源关系快照另存一个文件（体量可达数百 KiB，不随记录反复重写、也不进 claim-status 的输出）；这里只记状态。
	sourceRelationNeighborhoodSnapshotState: z.enum(["stored", "unreadable"]).nullable().default(null),
	// 用户选择「复制为独立新任务」的决定：先落盘再导入内容，中途重启后作业见到它就把复制做完，不再继续认领。
	copyAsIndependentTaskRequest: z
		.object({
			requestedAtEpochMs: z.number().int().nonnegative(),
			authorization: z.object({ userQuote: z.string().min(1), sourceReference: z.string().min(1) }),
		})
		.nullable()
		.default(null),
	// 发起认领时解析出的行动者（旧记录没有：导入事件改记在认领服务名下）。
	claimInitiatorLedgerActorEnvelope: peerTaskClaimInitiatorLedgerActorEnvelopeSchema.nullable().default(null),
	sourceTaskCreationOrigin: peerTaskClaimSourceTaskCreationOriginSchema.nullable().default(null),
	// 创始来源导入事件确认写进本机账本的时刻；为 null 时 runtime 启动恢复会再写一次（按幂等键去重）。
	creationOriginImportEventRecordedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
	// 复制为独立新任务之后与来源的对账；没复制过的认领为 null。
	copyReconciliation: peerTaskClaimCopyReconciliationSchema.nullable().default(null),
	// M9：来源关系快照里另一端也认领到本机的断言型关系已经处理完（导入、本机已有、或确定导不了）的时刻。
	// 为 null 的由后续激活与 runtime 启动恢复再处理（按幂等键去重）。
	sourceAssertedRelationImportSettledAtEpochMs: z.number().int().nonnegative().nullable().default(null),
	// 离线冷导入（Task Capsule v1）的重连合龙基线；普通在线认领为 null。
	offlineCapsuleReconciliationContext: peerTaskClaimOfflineCapsuleReconciliationContextSchema.nullable().default(null),
	// 从胶囊保留的来源时间元数据快照（含 originalTaskCreatedAtEpochMs，兼容 80e3d）。
	capsuleTimestampsSnapshot: taskCapsuleTimestampsSchema.nullable().default(null),
	// B 上卡片进入 Done 或永久删除后同步回 A 侧墓碑的持久队列状态。
	terminalStateSync: peerTaskClaimTerminalStateSyncSchema.nullable().default(null),
});
export type PeerTaskClaimRecord = z.infer<typeof peerTaskClaimRecordSchema>;

export function isPeerTaskClaimRecordSettled(record: Pick<PeerTaskClaimRecord, "phase">): boolean {
	return (
		record.phase === "active" ||
		record.phase === "discarded" ||
		record.phase === "failed" ||
		record.phase === "copied_as_independent_task"
	);
}

// 复制已经完成、还在等与来源对账的记录：认领本身已结束（来源同一张卡不能再认领一次），但后台作业还要继续查来源。
export function isPeerTaskClaimRecordAwaitingCopyReconciliation(
	record: Pick<PeerTaskClaimRecord, "phase" | "copyReconciliation">,
): boolean {
	return record.phase === "copied_as_independent_task" && record.copyReconciliation?.state === "watching";
}

// ── 本机接口（peerTaskClaim.*）────────────────────────────────────────────────

export const peerTaskClaimSourceSelectionSchema = z
	.object({
		sourcePeerInstanceId: persistentKanbanInstanceIdSchema,
		sourceWorkspaceId: z.string().min(1),
		taskIds: z.array(z.string().min(1)).min(1).max(200),
	})
	.strict();

export const peerTaskClaimPreviewRequestSchema = peerTaskClaimSourceSelectionSchema
	.extend({
		targetWorkspaceId: z.string().min(1).nullable(),
		// 用户选了一个本机找到、还没登记的仓库作目标：按它算 have 提交与只迁卡片的 base ref 阻塞项（只读 Git，不登记）。
		targetUnregisteredRepositoryPath: z.string().min(1).nullable().optional(),
	})
	.refine((input) => !(input.targetWorkspaceId && input.targetUnregisteredRepositoryPath), {
		message: "targetWorkspaceId 与 targetUnregisteredRepositoryPath 只能给一个。",
	});
export type PeerTaskClaimPreviewRequest = z.infer<typeof peerTaskClaimPreviewRequestSchema>;

const peerTaskClaimTargetRepositoryMatchSchema = z.enum(["origin_url", "directory_name"]);

export const peerTaskClaimPreviewResponseSchema = z.object({
	source: peerTaskReleasePreviewResponseSchema,
	// 按来源的仓库目录名与 origin URL 在本机已登记项目里找到的候选；用户或 CLI 显式选定。
	targetProjectCandidates: z.array(
		z.object({
			workspaceId: z.string(),
			workspacePath: z.string(),
			matchedBy: peerTaskClaimTargetRepositoryMatchSchema,
		}),
	),
	selectedTargetWorkspaceId: z.string().nullable(),
	// 在本机常用的项目目录（macOS 为 ~/Documents/GitHub，再加已登记项目最常见的父目录；仓库本身在其下 1–3 层）里
	// 找到、还没登记的同一仓库。选它作目标时随认领显式登记（界面以用户手势为授权，CLI 须附授权原话与来源）。
	unregisteredLocalRepositoryCandidates: z
		.array(
			z.object({
				repositoryPath: z.string(),
				matchedBy: peerTaskClaimTargetRepositoryMatchSchema,
				// 显式登记的路径预览指纹（projects.previewAdd 同一套）：登记时核对，预检之后变了就要重新预检。
				previewFingerprint: z.string(),
			}),
		)
		.default([]),
	// 没有已登记候选、又恰好只有一个按 origin 匹配到的未登记仓库时自动预选它；只按目录名匹配到的不预选。
	selectedUnregisteredLocalRepositoryPath: z.string().nullable().default(null),
	// 本机已登记与未登记都没有按 origin 匹配到的、来源又有 origin 时：建议从 origin 克隆（用本机自己的凭据）。
	// defaultTargetPath 为 null：默认位置已被占用或推不出来，要用户自己填。
	cloneSuggestion: z.object({ gitUrl: z.string(), defaultTargetPath: z.string().nullable() }).nullable().default(null),
	localRepositoryDiscovery: z
		.object({
			searchedRootDirectoryPaths: z.array(z.string()),
			// 目录太多或超时、没搜完：没找到不代表本机没有，可以手动选目录。
			truncated: z.boolean(),
		})
		.default({ searchedRootDirectoryPaths: [], truncated: false }),
	// 本机默认放权档（由全局 agentAutonomousModeEnabled 推出）：来源卡更宽时默认收紧到它。
	targetDefaultTaskAgentPermissionMode: z.string(),
	// 同一来源任务已经有未结束的认领时直接给出，不另开一条。
	existingOpenClaims: z.array(z.object({ taskId: z.string(), claimId: z.string(), phase: peerTaskClaimPhaseSchema })),
	// 两端 Codex CLI 版本对照：不同时 Codex 会话多半 fallback 成全新会话（数据库结构不同）。
	codexCliVersions: z.object({
		source: z.string().nullable(),
		target: z.string().nullable(),
		differ: z.boolean(),
	}),
});
export type PeerTaskClaimPreviewResponse = z.infer<typeof peerTaskClaimPreviewResponseSchema>;

// 目标项目还没在本机登记时，随认领显式登记：登记一个本机已有的仓库，或从 origin 克隆再登记。
// 登记走「添加项目」的同一条路径（projects.add）：界面请求以页面 nonce 校验通过的用户手势为授权；
// CLI 与 agent 必须附授权原话与来源（只能登记已有仓库，克隆只在界面里做）。
export const peerTaskClaimTargetProjectRegistrationSchema = z.discriminatedUnion("kind", [
	z
		.object({
			kind: z.literal("register_local_repository"),
			repositoryPath: z.string().min(1),
			previewFingerprint: z.string().min(1),
		})
		.strict(),
	z.object({ kind: z.literal("clone_repository"), gitUrl: z.string().min(1), targetPath: z.string().min(1) }).strict(),
]);
export type PeerTaskClaimTargetProjectRegistration = z.infer<typeof peerTaskClaimTargetProjectRegistrationSchema>;

export const peerTaskClaimStartRequestSchema = peerTaskClaimSourceSelectionSchema.extend({
	// 与 targetProjectRegistration 二选一。
	targetWorkspaceId: z.string().min(1).optional(),
	targetProjectRegistration: peerTaskClaimTargetProjectRegistrationSchema.optional(),
	targetProjectRegistrationAuthorization: z
		.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) })
		.optional(),
	busyStrategy: peerTaskReleaseBusyStrategySchema,
	keepSourceAgentPermissionMode: z.boolean().default(false),
	agentPermissionModeAuthorization: z
		.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) })
		.optional(),
	// 界面发起时的发起方标注（与建卡同一套规则：只在页面 nonce 已校验时生效，CLI 声明头优先）。
	boardMutationInitiatorOfClaimedTaskCards: webUiBoardMutationInitiatorSchema.optional(),
	// 用户预检时看到的那一代卡（任务号 → 创建时间）：发起时来源上的卡已换代（删除后复用了任务号）就不认领，
	// 免得用户对旧卡的确认冻结并迁走一张新卡。CLI 不带时按发起那一刻预检到的代次绑定。
	expectedSourceTaskIncarnationCreatedAtEpochMsByTaskId: z
		.record(z.string(), z.number().int().nonnegative())
		.optional(),
});
export type PeerTaskClaimStartRequest = z.infer<typeof peerTaskClaimStartRequestSchema>;
export const peerTaskClaimStartRequestWithExactlyOneTargetSchema = peerTaskClaimStartRequestSchema.refine(
	(input) => Boolean(input.targetWorkspaceId) !== Boolean(input.targetProjectRegistration),
	{ message: "targetWorkspaceId 与 targetProjectRegistration 必须恰好给一个。" },
);

export const peerTaskClaimStartResponseSchema = z.object({
	// 认领到的本机项目；这次随认领登记（或克隆后登记）了它时 registration 说明怎么来的，原本就已登记为 null。
	target: z
		.object({
			workspaceId: z.string(),
			workspacePath: z.string(),
			registration: z.enum(["registered_local_repository", "cloned_and_registered"]).nullable(),
		})
		.nullable()
		.default(null),
	// 预检就被挡下、没有启动认领的卡：带阻塞项原因码，CLI 与界面据此给出处理方式。
	notStarted: z.array(
		z.object({ taskId: z.string(), message: z.string(), blockers: z.array(peerTaskReleaseBlockerSchema) }),
	),
	claims: z.array(
		z.object({
			taskId: z.string(),
			claimId: z.string(),
			reusedExistingOpenClaim: z.boolean(),
			record: peerTaskClaimRecordSchema,
		}),
	),
});
export type PeerTaskClaimStartResponse = z.infer<typeof peerTaskClaimStartResponseSchema>;

export const peerTaskClaimStatusRequestSchema = z
	.object({ claimIds: z.array(peerTaskClaimIdSchema).max(200).optional() })
	.strict();
export const peerTaskClaimStatusResponseSchema = z.object({ claims: z.array(peerTaskClaimRecordSchema) });

export const peerTaskClaimIdOnlyRequestSchema = z.object({ claimId: peerTaskClaimIdSchema }).strict();
export const peerTaskClaimCopyAsIndependentTaskRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		// 两边可能各有一张可执行的卡：须本机用户明确授权。
		authorization: z.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) }),
	})
	.strict();
export const peerTaskClaimCopyAsIndependentTaskResponseSchema = z.object({
	copied: z.boolean(),
	message: z.string(),
	record: peerTaskClaimRecordSchema.nullable(),
});
// 整项目认领：列出来源项目里可以认领的卡（默认 Backlog、In Progress、Review、Validation；includeDoneTasks=true 时纳入已结案卡做只读归档）。
// 能不能迁出还要看预检的阻塞项，这里只按列与卡片状态初筛。
export const peerTaskClaimListClaimableSourceTasksRequestSchema = z
	.object({
		sourcePeerInstanceId: persistentKanbanInstanceIdSchema,
		sourceWorkspaceId: z.string().min(1),
		includeDoneTasks: z.boolean().optional(),
	})
	.strict();
export const peerTaskClaimListClaimableSourceTasksResponseSchema = z.object({
	tasks: z.array(z.object({ taskId: z.string(), title: z.string().nullable(), boardColumnId: z.string() })),
	truncated: z.boolean(),
});

// 来源卡在冻结那一刻的关系邻域（只读，给界面显示「来源实例上的关系」）。stored 才有快照。
export const peerTaskClaimSourceRelationNeighborhoodSnapshotResponseSchema = z.object({
	state: z.enum(["stored", "unreadable", "not_captured"]),
	snapshot: peerTaskClaimSourceRelationNeighborhoodSnapshotSchema.nullable(),
});
export type PeerTaskClaimSourceRelationNeighborhoodSnapshotResponse = z.infer<
	typeof peerTaskClaimSourceRelationNeighborhoodSnapshotResponseSchema
>;

// 停止复制之后的对账（只对还在对账的复制记录生效）。停止会请来源解除围栏、两边各自可执行：须本机用户授权。
export const peerTaskClaimStopCopyReconciliationRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		authorization: z.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) }),
		boardMutationInitiator: webUiBoardMutationInitiatorSchema.optional(),
	})
	.strict();
export const peerTaskClaimStopCopyReconciliationResponseSchema = z.object({
	stopped: z.boolean(),
	// 停止时发现来源其实已经确认迁出：这张卡转为了正常认领（不是失败）。
	upgradedToClaim: z.boolean(),
	message: z.string(),
	record: peerTaskClaimRecordSchema.nullable(),
});

export const peerTaskClaimDiscardResponseSchema = z.object({
	discarded: z.boolean(),
	message: z.string(),
	record: peerTaskClaimRecordSchema.nullable(),
});

// ── 本机 Task Capsule v1 导出、离线冷导入（策略 A）与墓碑终态补同步 ───────────────────────

export const peerTaskClaimExportTaskCapsuleRequestSchema = z
	.object({
		workspaceId: z.string().min(1),
		taskId: z.string().min(1),
		outputPath: z.string().min(1),
		carrierFormat: taskCapsuleCarrierFormatSchema.default("directory"),
		prerequisiteHaveCommits: z
			.array(z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u))
			.max(200)
			.default([]),
		allowDoneArchive: z.boolean().default(true),
	})
	.strict();
export type PeerTaskClaimExportTaskCapsuleRequest = z.infer<typeof peerTaskClaimExportTaskCapsuleRequestSchema>;

export const peerTaskClaimExportTaskCapsuleResponseSchema = z.object({
	outputPath: z.string(),
	carrierFormat: taskCapsuleCarrierFormatSchema,
	manifestSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	manifest: taskCapsuleV1ManifestSchema,
});
export type PeerTaskClaimExportTaskCapsuleResponse = z.infer<typeof peerTaskClaimExportTaskCapsuleResponseSchema>;

export const peerTaskClaimImportOfflineCapsuleRequestSchema = z
	.object({
		capsulePath: z.string().min(1),
		expectedManifestSha256: z
			.string()
			.regex(/^[0-9a-f]{64}$/u)
			.optional(),
		claimId: peerTaskClaimIdSchema.optional(),
		targetWorkspaceId: z.string().min(1).optional(),
		targetProjectRegistration: peerTaskClaimTargetProjectRegistrationSchema.optional(),
		targetProjectRegistrationAuthorization: z
			.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) })
			.optional(),
		keepSourceAgentPermissionMode: z.boolean().default(false),
		agentPermissionModeAuthorization: z
			.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) })
			.optional(),
		// 策略 A 默认 true：导入后允许立即手动继续，并在后台挂载 sourceReconciliation 待源机重连自动合龙。
		enableSourceReconciliation: z.boolean().default(true),
		// 默认校验来源与目标仓库的 origin URL 一致（两端均配置 origin 时）；显式传入 true 才允许导入不同 origin 的仓库。
		allowDifferentTargetRepository: z.boolean().optional(),
		boardMutationInitiatorOfClaimedTaskCards: webUiBoardMutationInitiatorSchema.optional(),
	})
	.strict();
export type PeerTaskClaimImportOfflineCapsuleRequest = z.infer<typeof peerTaskClaimImportOfflineCapsuleRequestSchema>;

export const peerTaskClaimImportOfflineCapsuleRequestWithExactlyOneTargetSchema =
	peerTaskClaimImportOfflineCapsuleRequestSchema.refine(
		(input) => Boolean(input.targetWorkspaceId) !== Boolean(input.targetProjectRegistration),
		{ message: "targetWorkspaceId 与 targetProjectRegistration 必须恰好给一个。" },
	);

export const peerTaskClaimImportOfflineCapsuleResponseSchema = z.object({
	reusedExistingImport: z.boolean(),
	claimId: peerTaskClaimIdSchema,
	capsuleId: z.string().uuid(),
	manifestSha256: z.string().regex(/^[0-9a-f]{64}$/u),
	targetWorkspaceId: z.string(),
	targetTaskId: z.string(),
	targetTaskIncarnationCreatedAtEpochMs: z.number().int().nonnegative(),
	restoredBoardColumnId: runtimeBoardColumnIdSchema,
	mainSessionContinuation: peerTaskClaimMainSessionContinuationSchema.nullable(),
	nativeConversationDivergences: z.array(peerTaskClaimNativeConversationDivergenceSchema),
	notices: z.array(peerTaskReleaseNoticeSchema),
	record: peerTaskClaimRecordSchema,
});
export type PeerTaskClaimImportOfflineCapsuleResponse = z.infer<typeof peerTaskClaimImportOfflineCapsuleResponseSchema>;

export const peerTaskClaimSyncTerminalStatesToSourcesRequestSchema = z
	.object({
		claimIds: z.array(peerTaskClaimIdSchema).max(200).optional(),
		sourcePeerInstanceId: persistentKanbanInstanceIdSchema.optional(),
	})
	.strict();
export type PeerTaskClaimSyncTerminalStatesToSourcesRequest = z.infer<
	typeof peerTaskClaimSyncTerminalStatesToSourcesRequestSchema
>;

export const peerTaskClaimSyncTerminalStatesToSourcesResponseSchema = z.object({
	results: z.array(
		z.object({
			claimId: peerTaskClaimIdSchema,
			targetTaskId: z.string(),
			sourcePeerInstanceId: persistentKanbanInstanceIdSchema,
			outcome: z.enum([
				"synced",
				"already_synced",
				"unsupported_by_source",
				"deferred_unreachable",
				"not_found",
				"rejected",
			]),
			message: z.string(),
		}),
	),
});
export type PeerTaskClaimSyncTerminalStatesToSourcesResponse = z.infer<
	typeof peerTaskClaimSyncTerminalStatesToSourcesResponseSchema
>;
