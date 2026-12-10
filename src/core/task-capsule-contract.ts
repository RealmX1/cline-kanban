import { z } from "zod";
import {
	runtimeBoardColumnIdSchema,
	runtimeLastAgentConversationUserHandoffObservationSchema,
	runtimeLastEffectiveAgentConversationActivityObservationSchema,
} from "./api-contract";
import {
	harnessPortabilityTierSchema,
	harnessSessionContinuationExpectationSchema,
} from "./harness-portability-contract";
import {
	peerInstanceDisplayReferenceSchema,
	peerInstanceTaskIncarnationReferenceSchema,
} from "./peer-task-claim-contract";
import {
	peerTaskPortableArchiveCompressionEncodingSchema,
	peerTaskReleaseGitMaterialSchema,
	peerTaskReleaseMaterialBlobSchema,
	peerTaskReleaseNoticeSchema,
	peerTaskReleaseTransferModeSchema,
} from "./peer-task-claim-protocol-contract";
import { taskClosureOutcomeSchema } from "./task-closure-contract";

// Task Capsule v1：纯数据、宿主无关的任务级一致性快照导出与冷导入契约。
//
// 设计原则：
// 1. 宿主与传输解耦：manifest 仅记录纯数据元数据与内容寻址 sha256 blob 清单，
//    物理载体可以是本地目录（capsule-manifest.json + blobs/<sha256>）、单文件 v2 归档，
//    也可以直接映射至外部对象存储（S3/R2/OSS）或 L3 NATS JetStream KV / Object Store + E2EE（d36c9），
//    无需二次格式转换。
// 2. 向后兼容：manifest 与子对象使用 `.strip()`，后续小版本新增可选字段不破坏旧端读取。
// 3. 时间元数据兼容位：预留原始任务创建时间与跨会话推进/交棒时间，不阻塞 80e3d。

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

export const TASK_CAPSULE_SCHEMA_VERSION = 1 as const;
export const TASK_CAPSULE_ARCHIVE_FORMAT_TAG = "kanban_task_capsule_v1" as const;
export const TASK_CAPSULE_MANIFEST_FILENAME = "capsule-manifest.json" as const;
export const TASK_CAPSULE_ENVELOPE_FILENAME = "capsule-envelope.json" as const;
export const TASK_CAPSULE_BLOBS_DIRECTORY_NAME = "blobs" as const;

export const taskCapsuleKindSchema = z.enum(["active_task_snapshot", "done_read_only_archive"]);
export type TaskCapsuleKind = z.infer<typeof taskCapsuleKindSchema>;

export const taskCapsuleConsistencyModeSchema = z.enum(["frozen_quiesced", "online_consistent_snapshot"]);
export type TaskCapsuleConsistencyMode = z.infer<typeof taskCapsuleConsistencyModeSchema>;

export const taskCapsuleCarrierFormatSchema = z.enum(["directory", "archive"]);
export type TaskCapsuleCarrierFormat = z.infer<typeof taskCapsuleCarrierFormatSchema>;

export const taskCapsuleBlobDescriptorSchema = peerTaskReleaseMaterialBlobSchema
	.extend({
		// 解压后的明文字节数（用于外部对象存储估算与双端 2 GiB 硬上限校验）。
		uncompressedByteLength: z.number().int().nonnegative().optional(),
		// 当 blob 为 portable file-set archive 时的压缩编码（identity / gzip / zstd）。
		compressionEncoding: peerTaskPortableArchiveCompressionEncodingSchema.optional(),
		// 与压缩编码无关的明文内容指纹，用于离线合龙比对（忽略 gzip/zstd/mtime 差异）。
		contentFingerprintSha256: sha256Schema.optional(),
	})
	.strip();
export type TaskCapsuleBlobDescriptor = z.infer<typeof taskCapsuleBlobDescriptorSchema>;

export const taskCapsuleSourceProjectSchema = z
	.object({
		workspaceId: z.string().min(1),
		repositoryDirectoryName: z.string().min(1),
		originUrlWithoutCredentials: z.string().nullable(),
	})
	.strip();
export type TaskCapsuleSourceProject = z.infer<typeof taskCapsuleSourceProjectSchema>;

export const taskCapsuleTimestampsSchema = z
	.object({
		// 保留任务跨设备链路上的最早原始创建时间（兼容 80e3d；无上游历史时等于 sourceCardCreatedAtEpochMs）。
		originalTaskCreatedAtEpochMs: z.number().int().nonnegative().nullable(),
		sourceCardCreatedAtEpochMs: z.number().int().nonnegative(),
		sourceCardUpdatedAtEpochMs: z.number().int().nonnegative(),
		taskDescriptionLastUpdatedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
		// 跨该卡全部归属会话聚合出的最新可信活动与交棒观测。
		lastEffectiveAgentConversationActivityObservation: runtimeLastEffectiveAgentConversationActivityObservationSchema
			.nullable()
			.default(null),
		lastAgentConversationUserHandoffObservation: runtimeLastAgentConversationUserHandoffObservationSchema
			.nullable()
			.default(null),
	})
	.strip();
export type TaskCapsuleTimestamps = z.infer<typeof taskCapsuleTimestampsSchema>;

// Done 只读归档的便携结案摘要：剔除源机本机绝对路径（archiveDirectory），保留业务结案事实与脱敏证据。
export const taskCapsulePortableClosureSummarySchema = z
	.object({
		closureRequestId: z.string().uuid().nullable().default(null),
		outcome: taskClosureOutcomeSchema,
		reason: z.string().nullable().default(null),
		authorizationSource: z.string().nullable().default(null),
		recordedAtEpochMs: z.number().int().nonnegative().nullable().default(null),
		headCommit: z.string().nullable().default(null),
		preservedFileCount: z.number().int().nonnegative().default(0),
		evidence: z.array(z.string()).default([]),
		acceptedDeliverables: z
			.array(
				z.object({
					description: z.string(),
					evidence: z.array(z.string()),
				}),
			)
			.default([]),
	})
	.strip();
export type TaskCapsulePortableClosureSummary = z.infer<typeof taskCapsulePortableClosureSummarySchema>;

export const taskCapsuleSessionPortabilitySummarySchema = z
	.object({
		taskConversationSessionId: z.string().min(1),
		role: z.enum(["main", "side"]),
		agentId: z.string().nullable(),
		nativeSessionId: z.string().nullable(),
		portabilityTier: harnessPortabilityTierSchema,
		expectedContinuation: harnessSessionContinuationExpectationSchema,
		nativeArchiveBlobSha256: sha256Schema.nullable().default(null),
		readOnlyHistoryOnly: z.boolean().default(false),
		degradationSummary: z.string().nullable().default(null),
	})
	.strip();
export type TaskCapsuleSessionPortabilitySummary = z.infer<typeof taskCapsuleSessionPortabilitySummarySchema>;

export const taskCapsuleReconciliationBaselineSchema = z
	.object({
		sourceCardUpdatedAtEpochMs: z.number().int().nonnegative(),
		sourceBoardColumnId: runtimeBoardColumnIdSchema,
		// storeLabel -> 明文内容 sha256 指纹（与压缩编码无关）
		sideStoreContentFingerprints: z.record(z.string(), sha256Schema).default({}),
	})
	.strip();
export type TaskCapsuleReconciliationBaseline = z.infer<typeof taskCapsuleReconciliationBaselineSchema>;

export const taskCapsuleV1ManifestSchema = z
	.object({
		schemaVersion: z.literal(TASK_CAPSULE_SCHEMA_VERSION),
		capsuleId: z.string().uuid(),
		capsuleKind: taskCapsuleKindSchema,
		consistencyMode: taskCapsuleConsistencyModeSchema,
		capturedAtEpochMs: z.number().int().nonnegative(),
		exclusionPolicySchemaVersion: z.number().int().positive(),
		sourceInstance: peerInstanceDisplayReferenceSchema,
		sourceProject: taskCapsuleSourceProjectSchema,
		sourceTask: peerInstanceTaskIncarnationReferenceSchema,
		sourceTaskTitle: z.string().nullable().default(null),
		boardColumnId: runtimeBoardColumnIdSchema,
		transferMode: peerTaskReleaseTransferModeSchema,
		timestamps: taskCapsuleTimestampsSchema,
		portableClosureSummary: taskCapsulePortableClosureSummarySchema.nullable().default(null),
		git: peerTaskReleaseGitMaterialSchema.nullable(),
		sessionPortabilitySummaries: z.array(taskCapsuleSessionPortabilitySummarySchema).default([]),
		reconciliationBaseline: taskCapsuleReconciliationBaselineSchema,
		blobs: z.array(taskCapsuleBlobDescriptorSchema),
		notices: z.array(peerTaskReleaseNoticeSchema).default([]),
	})
	.strip();
export type TaskCapsuleV1Manifest = z.infer<typeof taskCapsuleV1ManifestSchema>;

export const taskCapsuleV1EnvelopeSchema = z
	.object({
		schemaVersion: z.literal(TASK_CAPSULE_SCHEMA_VERSION),
		capsuleFormat: z.literal(TASK_CAPSULE_ARCHIVE_FORMAT_TAG),
		capsuleId: z.string().uuid(),
		manifestSha256: sha256Schema,
		capturedAtEpochMs: z.number().int().nonnegative(),
	})
	.strip();
export type TaskCapsuleV1Envelope = z.infer<typeof taskCapsuleV1EnvelopeSchema>;
