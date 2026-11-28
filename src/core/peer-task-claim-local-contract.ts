import { z } from "zod";
import { persistentKanbanInstanceIdSchema } from "./peer-kanban-instance-access-contract";
import {
	peerInstanceDisplayReferenceSchema,
	peerInstanceTaskIncarnationReferenceSchema,
	peerTaskClaimIdSchema,
	peerTaskClaimInitiatorSchema,
	peerTaskClaimMainSessionContinuationSchema,
	peerTaskReleaseBusyStrategySchema,
} from "./peer-task-claim-contract";
import {
	peerTaskClaimReadbackEvidenceSchema,
	peerTaskReleaseBlockerSchema,
	peerTaskReleaseMaterialManifestSchema,
	peerTaskReleaseNoticeSchema,
	peerTaskReleasePreviewResponseSchema,
	peerTaskReleaseRecordPhaseSchema,
} from "./peer-task-claim-protocol-contract";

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

// 主会话回落全新会话时给新会话的交接要点：只放转录之外读不到的结构化事实，不复述卡片内容。
export const peerTaskFreshMainSessionHandoverSchema = z.object({
	phaseGoalText: z.string().max(200).nullable(),
	recentProgressTexts: z.array(z.string().max(240)).max(5),
	untransferredItemTexts: z.array(z.string().max(400)).max(5),
});
export type PeerTaskFreshMainSessionHandover = z.infer<typeof peerTaskFreshMainSessionHandoverSchema>;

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
]);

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
			// 主会话回落全新会话时交给新会话的要点（随启动说明注入）；原生续接或没有会话时为 null。
			freshMainSessionHandover: peerTaskFreshMainSessionHandoverSchema.nullable().default(null),
		})
		.nullable()
		.default(null),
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

// ── 本机接口（peerTaskClaim.*）────────────────────────────────────────────────

export const peerTaskClaimSourceSelectionSchema = z
	.object({
		sourcePeerInstanceId: persistentKanbanInstanceIdSchema,
		sourceWorkspaceId: z.string().min(1),
		taskIds: z.array(z.string().min(1)).min(1).max(200),
	})
	.strict();

export const peerTaskClaimPreviewRequestSchema = peerTaskClaimSourceSelectionSchema.extend({
	targetWorkspaceId: z.string().min(1).nullable(),
});
export const peerTaskClaimPreviewResponseSchema = z.object({
	source: peerTaskReleasePreviewResponseSchema,
	// 按来源的仓库目录名与 origin URL 在本机已登记项目里找到的候选；用户或 CLI 显式选定。
	targetProjectCandidates: z.array(
		z.object({
			workspaceId: z.string(),
			workspacePath: z.string(),
			matchedBy: z.enum(["origin_url", "directory_name"]),
		}),
	),
	selectedTargetWorkspaceId: z.string().nullable(),
	// 本机默认放权档（由全局 agentAutonomousModeEnabled 推出）：来源卡更宽时默认收紧到它。
	targetDefaultTaskAgentPermissionMode: z.string(),
	// 同一来源任务已经有未结束的认领时直接给出，不另开一条。
	existingOpenClaims: z.array(z.object({ taskId: z.string(), claimId: z.string(), phase: peerTaskClaimPhaseSchema })),
	// 两端 Codex CLI 版本对照：不同时 Codex 会话多半回落全新会话（数据库结构不同）。
	codexCliVersions: z.object({
		source: z.string().nullable(),
		target: z.string().nullable(),
		differ: z.boolean(),
	}),
});
export type PeerTaskClaimPreviewResponse = z.infer<typeof peerTaskClaimPreviewResponseSchema>;

export const peerTaskClaimStartRequestSchema = peerTaskClaimSourceSelectionSchema.extend({
	targetWorkspaceId: z.string().min(1),
	busyStrategy: peerTaskReleaseBusyStrategySchema,
	keepSourceAgentPermissionMode: z.boolean().default(false),
	agentPermissionModeAuthorization: z
		.object({ userQuote: z.string().trim().min(1), sourceReference: z.string().trim().min(1) })
		.optional(),
});
export type PeerTaskClaimStartRequest = z.infer<typeof peerTaskClaimStartRequestSchema>;

export const peerTaskClaimStartResponseSchema = z.object({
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
export const peerTaskClaimDiscardResponseSchema = z.object({
	discarded: z.boolean(),
	message: z.string(),
	record: peerTaskClaimRecordSchema.nullable(),
});
