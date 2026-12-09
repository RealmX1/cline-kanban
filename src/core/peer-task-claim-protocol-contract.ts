import { z } from "zod";
import { runtimeBoardColumnIdSchema } from "./api-contract";
import {
	peerInstanceTaskIncarnationReferenceSchema,
	peerTaskClaimIdSchema,
	peerTaskReleaseBusyStrategySchema,
	taskPeerClaimedTaskTerminalKindSchema,
	taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema,
} from "./peer-task-claim-contract";
import { taskClosureOutcomeSchema } from "./task-closure-contract";

// 跨实例认领的对端协议（A 侧 `taskPeerRelease.*`）：只由来访实例 B 的 runtime 认领作业直接调用
//（作用域 peer_runtime_direct，聚合方永不转发）。全部输入都带 claimId，B 在第一次发送之前就把它落盘，
// 所以每个写接口都按 claimId 幂等：应答丢失后原样重发拿到的是同一条迁出记录。

const gitObjectIdSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

export const MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE = 200;
export const MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES = 2 * 1024 * 1024;
export const PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX = "/api/peer-task-release/material/";

export const peerTaskPortableArchiveCompressionEncodingSchema = z.enum(["identity", "gzip", "zstd"]);
export type PeerTaskPortableArchiveCompressionEncoding = z.infer<
	typeof peerTaskPortableArchiveCompressionEncodingSchema
>;

// ── 预检 ─────────────────────────────────────────────────────────────────────

// 阻塞项：存在任何一条，A 都不会受理这张卡的迁出请求（或在冻结时中止）。原因码稳定，说明给人看。
export const peerTaskReleaseBlockerCodeSchema = z.enum([
	"task_not_found_or_incarnation_changed",
	"task_closed_or_in_done",
	"task_shelved",
	"task_uses_inplace_worktree",
	"task_has_external_workflow_binding",
	"task_already_releasing_or_moved_out",
	"task_awaiting_release_from_its_own_source",
	"task_closure_in_progress",
	"task_main_session_handover_in_progress",
	"unsettled_queued_prompt_deliveries",
	"pending_agent_raised_user_decisions",
	"retired_agent_session",
	"git_working_state_not_transferable",
	"task_worktree_missing",
	// 任务名下还有没结束的后台命令执行：冻结要停会话，显式 Stop 会取消它们，所以先让它们结束。
	"live_task_command_executions",
	// Claude 会话被搬进了 Claude 的后台守护进程，对话在另一份转录里继续。
	"claude_session_moved_into_background",
	// 认领方本机加的（不来自所属实例）：只迁卡片的卡，本机仓库解析不了它的 base ref。
	"card_only_base_ref_missing_on_claiming_instance",
]);
export type PeerTaskReleaseBlockerCode = z.infer<typeof peerTaskReleaseBlockerCodeSchema>;

export const peerTaskReleaseBlockerSchema = z.object({
	code: peerTaskReleaseBlockerCodeSchema,
	message: z.string(),
	// git_working_state_not_transferable 时是 Git 模块的细分原因码。
	detailCode: z.string().optional(),
	taskConversationSessionId: z.string().optional(),
	paths: z.array(z.string()).max(20).optional(),
});
export type PeerTaskReleaseBlocker = z.infer<typeof peerTaskReleaseBlockerSchema>;

// 只提示、不迁移的项（stash、upstream 配置、被忽略的文件、不迁移的附属存储……）。
// taskConversationSessionId：提示只涉及某个会话时带上（例如该会话的原生对话没能导出），认领方据此逐会话说明。
export const peerTaskReleaseNoticeSchema = z.object({
	code: z.string(),
	message: z.string(),
	taskConversationSessionId: z.string().optional(),
	// 提示只涉及某个附属存储时带上它的名字（例如这一项没能导出）。
	sideStoreName: z.string().optional(),
});
export type PeerTaskReleaseNotice = z.infer<typeof peerTaskReleaseNoticeSchema>;

export const peerTaskReleaseSessionContinuationForecastSchema = z.object({
	taskConversationSessionId: z.string(),
	role: z.enum(["main", "side"]),
	agentId: z.string().nullable(),
	// native_resume：按原生身份续接；native_fork：原生 fork 到新路径；fresh_session：fallback 成全新会话加交接材料。
	expectedContinuation: z.enum(["native_resume", "native_fork", "fresh_session"]),
	reason: z.string(),
});

export const peerTaskReleasePreviewRequestSchema = z
	.object({
		taskIds: z.array(z.string().min(1)).min(1).max(MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE),
		// B 已有的提交：用来估算体量，并决定 bundle 能省掉哪些历史。
		prerequisiteHaveCommits: z.array(gitObjectIdSchema).max(200),
	})
	.strict();
export type PeerTaskReleasePreviewRequest = z.infer<typeof peerTaskReleasePreviewRequestSchema>;

// 迁出方式：
// - git_worktree：带工作树的完整迁移
// - card_only：没有工作树的活跃卡只迁卡片（从未启动、也没有会话的卡；到认领方再建工作树）
// - done_read_only_archive：已结案（Done）卡极轻只读归档，不建工作树也不校验 baseRef
// 新增取值均须先由所属实例预检声明支持后才在请求里携带（请求是 strict 的，旧版所属实例不认识）。
export const peerTaskReleaseTransferModeSchema = z.enum(["git_worktree", "card_only", "done_read_only_archive"]);
export type PeerTaskReleaseTransferMode = z.infer<typeof peerTaskReleaseTransferModeSchema>;

export const peerTaskReleasePreviewTaskSchema = z.object({
	taskId: z.string(),
	found: z.boolean(),
	taskIncarnationCreatedAtEpochMs: z.number().int().nonnegative().nullable(),
	title: z.string().nullable(),
	boardColumnId: runtimeBoardColumnIdSchema.nullable(),
	blockers: z.array(peerTaskReleaseBlockerSchema),
	notices: z.array(peerTaskReleaseNoticeSchema),
	estimatedTransferBytes: z.number().int().nonnegative().nullable(),
	largestSources: z.array(z.object({ path: z.string(), bytes: z.number().int().nonnegative() })),
	sessions: z.array(peerTaskReleaseSessionContinuationForecastSchema),
	headBranchName: z.string().nullable(),
	// 带权限含义的卡片设置：B 据此决定是否收紧（只收紧、不放宽）。
	taskAgentPermissionMode: z.string().nullable(),
	// 旧版所属实例不带：按 git_worktree。
	transferMode: peerTaskReleaseTransferModeSchema.optional(),
	// 卡片的 base ref（旧版不带）：只迁卡片时认领方据此确认本机仓库能从它建工作树。
	baseRef: z.string().optional(),
});
export type PeerTaskReleasePreviewTask = z.infer<typeof peerTaskReleasePreviewTaskSchema>;

export const peerTaskReleasePreviewResponseSchema = z.object({
	releasesTasksToPeerInstances: z.boolean(),
	repository: z.object({
		repositoryDirectoryName: z.string(),
		// 去掉凭据的 origin URL；没有 origin 时为 null。
		originUrlWithoutCredentials: z.string().nullable(),
		objectFormat: z.enum(["sha1", "sha256"]),
		// B 报来的 have 里 A 也认识的那些。
		recognizedPrerequisiteHaveCommits: z.array(gitObjectIdSchema),
	}),
	tasks: z.array(peerTaskReleasePreviewTaskSchema),
	// 所属实例支持「只迁卡片」（旧版不带）：认领方据此决定请求条目里能不能带 transferMode。
	cardOnlyTransferSupported: z.boolean().optional(),
	// 所属实例支持按批共享 bundle（旧版不带）：认领方据此决定请求条目里能不能带 batchId。
	batchedReleaseSupported: z.boolean().optional(),
	// 所属实例支持通过二进制 HTTP Range 流读取材料（旧版不带；不带时回退 readMaterialBlob）。
	binaryMaterialStreamSupported: z.boolean().optional(),
	// 所属实例支持 v2 单遍压缩文件集归档与同原生 UUID 自然键去重（旧版不带）。
	compressedPortableArchiveSupported: z.boolean().optional(),
	// 所属实例支持随迁 Claude ~/.claude/plans/ 与 Canonical Plan Store 快照（旧版不带）。
	claudePlansSideStoreSupported: z.boolean().optional(),
	// 所属实例支持已结案 Done 卡极轻只读归档迁移（旧版不带）。
	doneReadOnlyArchiveTransferSupported: z.boolean().optional(),
	// 所属实例支持离线冷导入（Task Capsule v1）后的重连合龙（reconcileOfflineCapsuleTakeover，旧版不带）。
	offlineCapsuleReconciliationSupported: z.boolean().optional(),
	// 所属实例支持接收认领方终态（Done / 永久删除）同步回写旧卡墓碑（syncClaimedTaskTerminalState，旧版不带）。
	terminalStateSyncSupported: z.boolean().optional(),
	// 来源上的 agent CLI 版本（读不到为 null；旧版本不带）。
	sourceNativeAgentCliVersions: z.object({ codex: z.string().nullable() }).optional(),
});
export type PeerTaskReleasePreviewResponse = z.infer<typeof peerTaskReleasePreviewResponseSchema>;

// ── 迁出记录的状态 ─────────────────────────────────────────────────────────────

export const peerTaskReleaseRecordPhaseSchema = z.enum(["requested", "frozen", "released", "aborted"]);
export type PeerTaskReleaseRecordPhase = z.infer<typeof peerTaskReleaseRecordPhaseSchema>;

export const peerTaskReleaseAbortReasonSchema = z.enum([
	"cancelled_by_claiming_instance",
	"cancelled_by_owning_user",
	"lease_expired",
	"grant_revoked",
	"blocked_at_freeze",
	"freeze_failed",
	"source_changed_after_freeze",
]);
export type PeerTaskReleaseAbortReason = z.infer<typeof peerTaskReleaseAbortReasonSchema>;

export const peerTaskReleaseMaterialBlobKindSchema = z.enum([
	"git_bundle",
	"task_card_snapshot",
	"task_session_summaries",
	"native_conversation_archive",
	// 附属存储（标签是存储名）。来源关系的只读快照也用这个种类（标签 source_relation_neighborhood_snapshot）：
	// 认不得某个标签的旧版认领方直接忽略它，不会因为新种类整条认领失败。
	"side_store_snapshot",
]);

export const peerTaskReleaseMaterialBlobSchema = z.object({
	sha256: sha256Schema,
	byteLength: z.number().int().nonnegative(),
	kind: peerTaskReleaseMaterialBlobKindSchema,
	// 同一 kind 下的区分（例如会话 ID）。
	label: z.string().max(200).optional(),
	// 多条看板会话指向同一 (agentId, nativeSessionId) 原生对话时，单一归档 blob 服务的全部会话 ID（仅在认领方声明支持时携带）。
	sharedLabels: z.array(z.string().max(200)).min(2).max(200).optional(),
});
export type PeerTaskReleaseMaterialBlob = z.infer<typeof peerTaskReleaseMaterialBlobSchema>;

export const peerTaskReleaseGitMaterialSchema = z.object({
	objectFormat: z.enum(["sha1", "sha256"]),
	headCommit: gitObjectIdSchema,
	indexTree: gitObjectIdSchema,
	worktreeTree: gitObjectIdSchema,
	indexCommit: gitObjectIdSchema,
	worktreeCommit: gitObjectIdSchema,
	headBranchName: z.string().nullable(),
	baseRef: z.string(),
	sourceRefNames: z.object({ head: z.string(), index: z.string(), worktree: z.string() }),
	bundleBlobSha256: sha256Schema,
	bundlePrerequisiteCommits: z.array(gitObjectIdSchema),
});
export type PeerTaskReleaseGitMaterial = z.infer<typeof peerTaskReleaseGitMaterialSchema>;

// 冻结那一刻的材料清单。B 的回读证据带着清单摘要回来，A 按摘要核对 B 读到的就是这一份。
export const peerTaskReleaseMaterialManifestSchema = z.object({
	schemaVersion: z.literal(1),
	claimId: peerTaskClaimIdSchema,
	sourceTask: peerInstanceTaskIncarnationReferenceSchema,
	frozenAtEpochMs: z.number().int().nonnegative(),
	boardColumnId: runtimeBoardColumnIdSchema,
	// 只迁卡片时为 null（只发给声明了支持的认领方）。
	git: peerTaskReleaseGitMaterialSchema.nullable(),
	blobs: z.array(peerTaskReleaseMaterialBlobSchema),
	notices: z.array(peerTaskReleaseNoticeSchema),
});
export type PeerTaskReleaseMaterialManifest = z.infer<typeof peerTaskReleaseMaterialManifestSchema>;

export const peerTaskReleaseStatusSchema = z.discriminatedUnion("found", [
	z.object({ found: z.literal(false), claimId: peerTaskClaimIdSchema }),
	z.object({
		found: z.literal(true),
		claimId: peerTaskClaimIdSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		phase: peerTaskReleaseRecordPhaseSchema,
		busyStrategy: peerTaskReleaseBusyStrategySchema,
		abortReason: peerTaskReleaseAbortReasonSchema.nullable(),
		abortMessage: z.string().nullable(),
		requestedAtEpochMs: z.number().int().nonnegative(),
		frozenAtEpochMs: z.number().int().nonnegative().nullable(),
		releasedAtEpochMs: z.number().int().nonnegative().nullable(),
		acknowledgedAtEpochMs: z.number().int().nonnegative().nullable(),
		// requested 阶段在等什么（例如「等会话回到等待输入」），给人看。
		waitingFor: z.string().nullable(),
		manifest: peerTaskReleaseMaterialManifestSchema.nullable(),
		manifestSha256: sha256Schema.nullable(),
	}),
]);
export type PeerTaskReleaseStatus = z.infer<typeof peerTaskReleaseStatusSchema>;

// ── 写接口 ─────────────────────────────────────────────────────────────────────

export const peerTaskReleaseRequestItemSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		busyStrategy: peerTaskReleaseBusyStrategySchema,
		transferMode: peerTaskReleaseTransferModeSchema.optional(),
		// 同一批认领（一次发起的多张卡）：所属实例冻结时为整批打一个共享的 bundle，共享历史只传一次。
		// 只在所属实例预检声明 batchedReleaseSupported 时才带（请求是 strict 的）。
		batchId: z.string().uuid().optional(),
		// 认领方接受的 v2 可移植文件集压缩编码列表；只在所属实例预检声明 compressedPortableArchiveSupported 时才带。
		acceptedPortableArchiveEncodings: z
			.array(peerTaskPortableArchiveCompressionEncodingSchema)
			.min(1)
			.max(4)
			.optional(),
		// 认领方支持按 (agentId, nativeSessionId) 共享单份原生会话归档；只在所属实例预检声明 compressedPortableArchiveSupported 时才带。
		sharedNativeConversationArchiveSupported: z.boolean().optional(),
	})
	.strict();
export type PeerTaskReleaseRequestItem = z.infer<typeof peerTaskReleaseRequestItemSchema>;

export const peerTaskReleaseRequestSchema = z
	.object({
		items: z.array(peerTaskReleaseRequestItemSchema).min(1).max(MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE),
		// B 的目标仓库已有的提交：冻结时 bundle 省掉这些历史。A 不认识的会被丢弃。
		prerequisiteHaveCommits: z.array(gitObjectIdSchema).max(200).default([]),
	})
	.strict();

export const peerTaskReleaseRequestOutcomeSchema = z.discriminatedUnion("outcome", [
	z.object({ outcome: z.literal("accepted"), claimId: peerTaskClaimIdSchema, status: peerTaskReleaseStatusSchema }),
	z.object({
		outcome: z.literal("rejected"),
		claimId: peerTaskClaimIdSchema,
		rejectionCode: z.enum([
			"releasing_disabled_on_owning_instance",
			"claim_id_reused_with_different_request",
			"task_already_releasing_under_another_claim",
			"blocked",
		]),
		message: z.string(),
		blockers: z.array(peerTaskReleaseBlockerSchema),
	}),
]);
export type PeerTaskReleaseRequestOutcome = z.infer<typeof peerTaskReleaseRequestOutcomeSchema>;
export const peerTaskReleaseRequestResponseSchema = z.object({ results: z.array(peerTaskReleaseRequestOutcomeSchema) });
export type PeerTaskReleaseRequestResponse = z.infer<typeof peerTaskReleaseRequestResponseSchema>;

export const peerTaskReleaseStatusRequestSchema = z
	.object({ claimIds: z.array(peerTaskClaimIdSchema).min(1).max(MAXIMUM_PEER_TASK_RELEASE_BATCH_SIZE) })
	.strict();
export const peerTaskReleaseStatusResponseSchema = z.object({ releases: z.array(peerTaskReleaseStatusSchema) });
export type PeerTaskReleaseStatusResponse = z.infer<typeof peerTaskReleaseStatusResponseSchema>;

export const peerTaskReleaseMaterialBlobReadRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		blobSha256: sha256Schema,
		offset: z.number().int().nonnegative(),
		length: z.number().int().positive().max(MAXIMUM_PEER_TASK_RELEASE_MATERIAL_BLOB_CHUNK_BYTES),
	})
	.strict();
export const peerTaskReleaseMaterialBlobReadResponseSchema = z.object({
	dataBase64: z.string(),
	totalByteLength: z.number().int().nonnegative(),
});

// B 物化之后的回读证据：A 核对它与冻结清单一致，并在记录锁内重算自己的工作树，确认冻结之后没被改动。
// 只迁卡片时 Git 三项为 null（只发给声明了支持的所属实例）。
export const peerTaskClaimReadbackEvidenceSchema = z
	.object({
		manifestSha256: sha256Schema,
		headCommit: gitObjectIdSchema.nullable(),
		indexTree: gitObjectIdSchema.nullable(),
		worktreeTree: gitObjectIdSchema.nullable(),
		verifiedBlobSha256s: z.array(sha256Schema),
	})
	.strict();
export type PeerTaskClaimReadbackEvidence = z.infer<typeof peerTaskClaimReadbackEvidenceSchema>;

export const peerTaskReleaseCommitRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		readbackEvidence: peerTaskClaimReadbackEvidenceSchema,
		claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema,
	})
	.strict();
export const peerTaskReleaseCommitResponseSchema = z.object({
	outcome: z.enum(["released", "aborted", "rejected"]),
	message: z.string().nullable(),
	status: peerTaskReleaseStatusSchema,
});
export type PeerTaskReleaseCommitResponse = z.infer<typeof peerTaskReleaseCommitResponseSchema>;

export const peerTaskReleaseClaimIdRequestSchema = z.object({ claimId: peerTaskClaimIdSchema }).strict();
export const peerTaskReleaseAcknowledgeResponseSchema = z.object({ status: peerTaskReleaseStatusSchema });
// not_found：所属实例上找不到这次认领。对认领方而言这是「结果未知」（I3），不能当成已中止。
export const peerTaskReleaseCancelResponseSchema = z.object({
	outcome: z.enum(["aborted", "already_released", "not_found"]),
	status: peerTaskReleaseStatusSchema,
});
export type PeerTaskReleaseCancelResponse = z.infer<typeof peerTaskReleaseCancelResponseSchema>;

// ── 离线冷导入（Task Capsule v1）重连合龙（D1 推荐方案）────────────────────────────────────
// 源设备失联期间 B 通过离线胶囊导入后，待 A 重新上线时 B 调用此接口核验：
// 若 A 自胶囊捕获以来卡片/工作树/附属存储均未改动，A 原子写入 released 墓碑并围栏旧卡；
// 若 A 已改动或已被他端认领，A 不动旧卡并返回 diverged，由 B 显式标出分叉。
export const peerTaskReleaseReconcileOfflineCapsuleTakeoverRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		capsuleId: z.string().uuid(),
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema,
		expectedSourceBoardColumnId: runtimeBoardColumnIdSchema,
		expectedSourceCardUpdatedAtEpochMs: z.number().int().nonnegative(),
		expectedSourceGitTrees: z
			.object({
				headCommit: gitObjectIdSchema,
				indexTree: gitObjectIdSchema,
				worktreeTree: gitObjectIdSchema,
			})
			.strict()
			.nullable(),
		expectedSourceSideStoreFingerprints: z.record(z.string(), sha256Schema).optional(),
	})
	.strict();
export type PeerTaskReleaseReconcileOfflineCapsuleTakeoverRequest = z.infer<
	typeof peerTaskReleaseReconcileOfflineCapsuleTakeoverRequestSchema
>;

export const peerTaskReleaseReconcileOfflineCapsuleTakeoverResponseSchema = z.object({
	outcome: z.enum(["released", "diverged", "not_found", "rejected"]),
	divergenceReason: z.string().nullable(),
	message: z.string().nullable(),
	status: peerTaskReleaseStatusSchema.nullable(),
});
export type PeerTaskReleaseReconcileOfflineCapsuleTakeoverResponse = z.infer<
	typeof peerTaskReleaseReconcileOfflineCapsuleTakeoverResponseSchema
>;

// ── B→A 墓碑终态同步（D3 推荐方案）──────────────────────────────────────────────────────
// B 上的已认领卡移入 Done 或永久删除后，通知 A 将对应的 released 墓碑卡写入 claimedTaskTerminalState
// 并把底层列移入 trash（消除 Review 幽灵卡），同时严守 I4 保留 A 上原工作树与 refs 直到人工永久删除。
export const peerTaskReleaseSyncClaimedTaskTerminalStateRequestSchema = z
	.object({
		claimId: peerTaskClaimIdSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		claimedTaskOnPeerInstance: peerInstanceTaskIncarnationReferenceSchema,
		terminalKind: taskPeerClaimedTaskTerminalKindSchema,
		observedAtEpochMs: z.number().int().nonnegative(),
		closureOutcome: taskClosureOutcomeSchema.nullable().optional(),
		closureReason: z.string().nullable().optional(),
		closedAtEpochMs: z.number().int().nonnegative().nullable().optional(),
	})
	.strict();
export type PeerTaskReleaseSyncClaimedTaskTerminalStateRequest = z.infer<
	typeof peerTaskReleaseSyncClaimedTaskTerminalStateRequestSchema
>;

export const peerTaskReleaseSyncClaimedTaskTerminalStateResponseSchema = z.object({
	outcome: z.enum(["synced", "already_synced", "not_found", "rejected"]),
	message: z.string().nullable(),
	movedSourceTombstoneToDone: z.boolean(),
	claimedTaskTerminalState: taskReleasingToPeerInstanceClaimedTaskTerminalStateSchema.nullable(),
});
export type PeerTaskReleaseSyncClaimedTaskTerminalStateResponse = z.infer<
	typeof peerTaskReleaseSyncClaimedTaskTerminalStateResponseSchema
>;
