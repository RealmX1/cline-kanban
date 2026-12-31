import { z } from "zod";

export const FILE_EXCHANGE_PROTOCOL_VERSION = 1 as const;
export const FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION = 1 as const;

export const FILE_EXCHANGE_ROOT_DIRECTORY_NAME = "file-exchange" as const;

export const KANBAN_TASK_INBOX_DIR_ENV = "KANBAN_TASK_INBOX_DIR" as const;
export const KANBAN_TASK_OUTBOX_DIR_ENV = "KANBAN_TASK_OUTBOX_DIR" as const;
export const KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV =
	"KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY" as const;

export const DEFAULT_WORKSPACE_INBOX_REPO_SUBDIR = ".kanban-inbox" as const;

export const DEFAULT_MAX_TRANSFER_BYTES = 256 * 1024 * 1024; // 256 MiB
export const DEFAULT_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_MAX_FILES_PER_TRANSFER = 5_000;
export const DEFAULT_TASK_INBOX_QUOTA_BYTES = 512 * 1024 * 1024;
export const DEFAULT_TASK_OUTBOX_QUOTA_BYTES = 512 * 1024 * 1024;
export const DEFAULT_WORKSPACE_INBOX_QUOTA_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_INSTANCE_TOTAL_QUOTA_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const DEFAULT_TRANSFER_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
export const DEFAULT_STALE_STAGING_TTL_MS = 60 * 60 * 1000; // 1 hour

export const DEFAULT_FILE_EXCHANGE_LIMITS = {
	maxTransferBytes: DEFAULT_MAX_TRANSFER_BYTES,
	maxExtractedBytes: DEFAULT_MAX_EXTRACTED_BYTES,
	maxFilesPerTransfer: DEFAULT_MAX_FILES_PER_TRANSFER,
	taskInboxQuotaBytes: DEFAULT_TASK_INBOX_QUOTA_BYTES,
	taskOutboxQuotaBytes: DEFAULT_TASK_OUTBOX_QUOTA_BYTES,
	workspaceInboxQuotaBytes: DEFAULT_WORKSPACE_INBOX_QUOTA_BYTES,
	instanceTotalQuotaBytes: DEFAULT_INSTANCE_TOTAL_QUOTA_BYTES,
	transferTtlMs: DEFAULT_TRANSFER_TTL_MS,
	staleStagingTtlMs: DEFAULT_STALE_STAGING_TTL_MS,
} as const;

export const FILE_EXCHANGE_PAYLOAD_FORMATS = ["single_file", "kpa_archive"] as const;
export const fileExchangePayloadFormatSchema = z.enum(FILE_EXCHANGE_PAYLOAD_FORMATS);
export type FileExchangePayloadFormat = z.infer<typeof fileExchangePayloadFormatSchema>;

export const FILE_EXCHANGE_SENDER_ACTOR_KINDS = ["cli", "agent", "web_ui", "unknown"] as const;
export const fileExchangeSenderActorKindSchema = z.enum(FILE_EXCHANGE_SENDER_ACTOR_KINDS);
export type FileExchangeSenderActorKind = z.infer<typeof fileExchangeSenderActorKindSchema>;

export const FILE_EXCHANGE_TARGET_KINDS = ["task_inbox", "workspace_inbox"] as const;
export const fileExchangeTargetKindSchema = z.enum(FILE_EXCHANGE_TARGET_KINDS);
export type FileExchangeTargetKind = z.infer<typeof fileExchangeTargetKindSchema>;

export const WORKSPACE_INBOX_MODES = ["disabled", "runtime_home_only", "repo_subdir"] as const;
export const workspaceInboxModeSchema = z.enum(WORKSPACE_INBOX_MODES);
export type WorkspaceInboxMode = z.infer<typeof workspaceInboxModeSchema>;

export const FILE_EXCHANGE_LANDED_STORAGE_MODES = [
	"task_inbox_runtime_home",
	"workspace_inbox_runtime_home",
	"workspace_inbox_repo_subdir",
	"workspace_inbox_shadow_dir",
] as const;
export const fileExchangeLandedStorageModeSchema = z.enum(FILE_EXCHANGE_LANDED_STORAGE_MODES);
export type FileExchangeLandedStorageMode = z.infer<typeof fileExchangeLandedStorageModeSchema>;

export const FILE_EXCHANGE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
export const fileExchangeIdSchema = z.string().regex(FILE_EXCHANGE_ID_PATTERN, "标识符格式不合法。");

export const FILE_EXCHANGE_SHA256_PATTERN = /^[0-9a-f]{64}$/u;
export const fileExchangeSha256Schema = z.string().regex(FILE_EXCHANGE_SHA256_PATTERN, "SHA-256 格式不合法。");

export const fileExchangeFileEntrySchema = z.object({
	relativePath: z.string().min(1).max(1024),
	byteLength: z.number().int().nonnegative(),
	sha256: fileExchangeSha256Schema,
});
export type FileExchangeFileEntry = z.infer<typeof fileExchangeFileEntrySchema>;

export const fileExchangeSkippedEntrySchema = z.object({
	relativePath: z.string().min(1).max(1024),
	category: z.string().min(1).max(80),
	rule: z.string().min(1).max(200),
});
export type FileExchangeSkippedEntry = z.infer<typeof fileExchangeSkippedEntrySchema>;

export const fileExchangeSourceAttributionSchema = z.object({
	originKind: z.enum(["local_task", "local_cli", "local_web_ui", "peer_instance", "unknown"]),
	instanceId: z.string().min(1).max(64).nullable(),
	instanceDisplayName: z.string().min(1).max(120).nullable(),
	peerGrantId: z.string().min(1).max(128).nullable().optional(),
	workspaceId: z.string().min(1).max(256).nullable(),
	taskId: z.string().min(1).max(128).nullable(),
	actorKind: z.string().min(1).max(120).nullable(),
	declaredSummary: z.string().max(400).nullable(),
});
export type FileExchangeSourceAttribution = z.infer<typeof fileExchangeSourceAttributionSchema>;

export const fileExchangeOutboxManifestSchema = z.object({
	schemaVersion: z.literal(FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION),
	kind: z.literal("outbox_package"),
	packageId: fileExchangeIdSchema,
	workspaceId: z.string().min(1),
	taskId: z.string().min(1),
	label: z.string().max(160).nullable(),
	note: z.string().max(2000).nullable(),
	createdAtEpochMs: z.number().int().nonnegative(),
	expiresAtEpochMs: z.number().int().nonnegative(),
	pinned: z.boolean().default(false),
	totalBytes: z.number().int().nonnegative(),
	archiveByteLength: z.number().int().nonnegative(),
	archiveSha256: fileExchangeSha256Schema,
	archiveFormatVersion: z.union([z.literal(1), z.literal(2)]),
	fileCount: z.number().int().nonnegative(),
	files: z.array(fileExchangeFileEntrySchema),
	skippedEntries: z.array(fileExchangeSkippedEntrySchema).default([]),
	sourceAttribution: fileExchangeSourceAttributionSchema,
});
export type FileExchangeOutboxManifest = z.infer<typeof fileExchangeOutboxManifestSchema>;

export const fileExchangeInboxManifestSchema = z.object({
	schemaVersion: z.literal(FILE_EXCHANGE_MANIFEST_SCHEMA_VERSION),
	kind: z.literal("inbox_transfer"),
	transferId: fileExchangeIdSchema,
	idempotencyKey: z.string().min(1).max(256).nullable(),
	targetKind: fileExchangeTargetKindSchema,
	workspaceId: z.string().min(1),
	taskId: z.string().min(1).nullable(),
	label: z.string().max(160).nullable(),
	note: z.string().max(2000).nullable(),
	receivedAtEpochMs: z.number().int().nonnegative(),
	expiresAtEpochMs: z.number().int().nonnegative(),
	pinned: z.boolean().default(false),
	totalBytes: z.number().int().nonnegative(),
	payloadSha256: fileExchangeSha256Schema,
	fileCount: z.number().int().nonnegative(),
	storageMode: fileExchangeLandedStorageModeSchema,
	landedDirectoryPath: z.string().min(1),
	files: z.array(fileExchangeFileEntrySchema),
	skippedEntries: z.array(fileExchangeSkippedEntrySchema).default([]),
	sourceAttribution: fileExchangeSourceAttributionSchema,
});
export type FileExchangeInboxManifest = z.infer<typeof fileExchangeInboxManifestSchema>;

export const workspaceInboxSettingsSchema = z.object({
	schemaVersion: z.literal(1).default(1),
	mode: workspaceInboxModeSchema.default("runtime_home_only"),
	repoRelativeDir: z.string().min(1).max(200).default(DEFAULT_WORKSPACE_INBOX_REPO_SUBDIR),
	updatedAtEpochMs: z.number().int().nonnegative().optional(),
});
export type WorkspaceInboxSettings = z.infer<typeof workspaceInboxSettingsSchema>;

export const workspaceInboxEffectiveSettingsSchema = z.object({
	configuredMode: workspaceInboxModeSchema,
	effectiveMode: workspaceInboxModeSchema,
	repoRelativeDir: z.string().min(1).max(200),
	repositoryVisibility: z.enum(["private", "public", "local_filesystem", "unknown"]),
	repositoryVisibilityReason: z.string(),
	openRepoGuardApplied: z.boolean(),
	shadowWorkspaceRootPath: z.string().nullable(),
});
export type WorkspaceInboxEffectiveSettings = z.infer<typeof workspaceInboxEffectiveSettingsSchema>;

export const fileExchangePublishRequestSchema = z.object({
	taskId: z.string().min(1),
	sourcePaths: z.array(z.string().min(1)).min(1).max(200),
	label: z.string().max(160).optional(),
	note: z.string().max(2000).optional(),
	strictNoSkip: z.boolean().optional(),
	pinned: z.boolean().optional(),
});
export type FileExchangePublishRequest = z.infer<typeof fileExchangePublishRequestSchema>;

export const fileExchangePublishResponseSchema = z.object({
	ok: z.literal(true),
	manifest: fileExchangeOutboxManifestSchema,
	archivePath: z.string().min(1),
});
export type FileExchangePublishResponse = z.infer<typeof fileExchangePublishResponseSchema>;

export const fileExchangeSendLocalRequestSchema = z
	.object({
		targetKind: fileExchangeTargetKindSchema,
		targetWorkspaceId: z.string().min(1).optional(),
		targetTaskId: z.string().min(1).optional(),
		expectedTargetTaskIncarnationCreatedAtEpochMs: z.number().int().positive().optional(),
		sourceTaskId: z.string().min(1).optional(),
		sourcePaths: z.array(z.string().min(1)).min(1).max(200),
		label: z.string().max(160).optional(),
		note: z.string().max(2000).optional(),
		idempotencyKey: z.string().min(1).max(200).optional(),
		strictNoSkip: z.boolean().optional(),
		pinned: z.boolean().optional(),
	})
	.superRefine((value, ctx) => {
		if (value.targetKind === "task_inbox" && !value.targetTaskId) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["targetTaskId"],
				message: "投递到 task_inbox 时必须提供 targetTaskId。",
			});
		}
	});
export type FileExchangeSendLocalRequest = z.infer<typeof fileExchangeSendLocalRequestSchema>;

export const fileExchangeSendLocalResponseSchema = z.object({
	ok: z.literal(true),
	deduplicated: z.boolean(),
	manifest: fileExchangeInboxManifestSchema,
});
export type FileExchangeSendLocalResponse = z.infer<typeof fileExchangeSendLocalResponseSchema>;

export const fileExchangePullLocalRequestSchema = z.object({
	sourceWorkspaceId: z.string().min(1).optional(),
	sourceTaskId: z.string().min(1),
	packageId: fileExchangeIdSchema,
	targetKind: fileExchangeTargetKindSchema.default("task_inbox"),
	targetTaskId: z.string().min(1).optional(),
	expectedTargetTaskIncarnationCreatedAtEpochMs: z.number().int().positive().optional(),
	idempotencyKey: z.string().min(1).max(200).optional(),
	pinned: z.boolean().optional(),
});
export type FileExchangePullLocalRequest = z.infer<typeof fileExchangePullLocalRequestSchema>;

export const fileExchangePullLocalResponseSchema = z.object({
	ok: z.literal(true),
	deduplicated: z.boolean(),
	manifest: fileExchangeInboxManifestSchema,
});
export type FileExchangePullLocalResponse = z.infer<typeof fileExchangePullLocalResponseSchema>;

export const fileExchangeListRequestSchema = z.object({
	scope: z.enum(["task", "workspace", "all"]).default("all"),
	taskId: z.string().min(1).optional(),
});
export type FileExchangeListRequest = z.infer<typeof fileExchangeListRequestSchema>;

export const fileExchangeListResponseSchema = z.object({
	ok: z.literal(true),
	workspaceId: z.string().min(1),
	taskId: z.string().min(1).nullable(),
	taskInbox: z.array(fileExchangeInboxManifestSchema),
	taskOutbox: z.array(fileExchangeOutboxManifestSchema),
	workspaceInbox: z.array(fileExchangeInboxManifestSchema),
});
export type FileExchangeListResponse = z.infer<typeof fileExchangeListResponseSchema>;

export const fileExchangeInspectRequestSchema = z.object({
	entryId: fileExchangeIdSchema,
	taskId: z.string().min(1).optional(),
});
export type FileExchangeInspectRequest = z.infer<typeof fileExchangeInspectRequestSchema>;

export const fileExchangeInspectResponseSchema = z.object({
	ok: z.literal(true),
	entry: z.union([fileExchangeInboxManifestSchema, fileExchangeOutboxManifestSchema]),
});
export type FileExchangeInspectResponse = z.infer<typeof fileExchangeInspectResponseSchema>;

export const fileExchangeSetWorkspaceInboxSettingsRequestSchema = z.object({
	mode: workspaceInboxModeSchema.optional(),
	repoRelativeDir: z.string().min(1).max(200).optional(),
});
export type FileExchangeSetWorkspaceInboxSettingsRequest = z.infer<
	typeof fileExchangeSetWorkspaceInboxSettingsRequestSchema
>;

export const fileExchangeWorkspaceInboxSettingsResponseSchema = z.object({
	ok: z.literal(true),
	workspaceId: z.string().min(1),
	settings: workspaceInboxEffectiveSettingsSchema,
});
export type FileExchangeWorkspaceInboxSettingsResponse = z.infer<
	typeof fileExchangeWorkspaceInboxSettingsResponseSchema
>;

// ── Slice 2：跨实例 HTTP 二进制流协议常量与契约 ─────────────────────────────────────

export const PEER_FILE_EXCHANGE_INBOUND_PATH = "/api/peer-file-exchange/inbound" as const;
export const PEER_FILE_EXCHANGE_OUTBOX_STREAM_PATH_PREFIX = "/api/peer-file-exchange/outbox/" as const;
export const PEER_FILE_EXCHANGE_ENTRY_FILE_PATH = "/api/peer-file-exchange/entry-file" as const;

export const PEER_FILE_EXCHANGE_META_HEADER = "x-kanban-file-exchange-meta" as const;
export const PEER_FILE_EXCHANGE_FORMAT_HEADER = "x-kanban-file-exchange-format" as const;
export const PEER_FILE_EXCHANGE_SHA256_HEADER = "x-kanban-file-exchange-sha256" as const;
export const PEER_FILE_EXCHANGE_MANIFEST_HEADER = "x-kanban-file-exchange-manifest" as const;

export const PEER_FILE_EXCHANGE_MAX_META_HEADER_BYTES = 16 * 1024;

export const peerFileExchangeInboundMetadataHeaderSchema = z
	.object({
		version: z.literal(FILE_EXCHANGE_PROTOCOL_VERSION),
		targetKind: fileExchangeTargetKindSchema,
		targetTaskId: z.string().min(1).max(128).optional(),
		expectedTargetTaskIncarnationCreatedAtEpochMs: z.number().int().positive().optional(),
		idempotencyKey: z.string().min(1).max(200),
		format: fileExchangePayloadFormatSchema,
		singleFileRelativePath: z.string().min(1).max(512).optional(),
		payloadSha256: z.string().regex(/^[0-9a-f]{64}$/u),
		payloadBytes: z.number().int().nonnegative(),
		label: z.string().max(160).optional(),
		note: z.string().max(1000).optional(),
		skippedEntries: z.array(fileExchangeSkippedEntrySchema).max(200).optional(),
		senderTaskId: z.string().min(1).max(128).optional(),
		senderWorkspaceId: z.string().min(1).max(256).optional(),
		senderActorKind: fileExchangeSenderActorKindSchema.default("cli"),
		pinned: z.boolean().optional(),
	})
	.superRefine((value, ctx) => {
		if (value.targetKind === "task_inbox" && !value.targetTaskId) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["targetTaskId"],
				message: "投递到 task_inbox 时必须提供 targetTaskId。",
			});
		}
		if (value.format === "single_file" && !value.singleFileRelativePath) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["singleFileRelativePath"],
				message: "single_file 格式必须提供 singleFileRelativePath。",
			});
		}
	});
export type PeerFileExchangeInboundMetadataHeader = z.infer<typeof peerFileExchangeInboundMetadataHeaderSchema>;

export const peerFileExchangeInboundHttpResponseSchema = z.object({
	ok: z.literal(true),
	deduplicated: z.boolean(),
	manifest: fileExchangeInboxManifestSchema,
});
export type PeerFileExchangeInboundHttpResponse = z.infer<typeof peerFileExchangeInboundHttpResponseSchema>;

export const fileExchangeListTaskOutboxRequestSchema = z.object({
	taskId: z.string().min(1),
});
export type FileExchangeListTaskOutboxRequest = z.infer<typeof fileExchangeListTaskOutboxRequestSchema>;

export const fileExchangeListTaskOutboxResponseSchema = z.object({
	ok: z.literal(true),
	workspaceId: z.string().min(1),
	taskId: z.string().min(1),
	taskOutbox: z.array(fileExchangeOutboxManifestSchema),
});
export type FileExchangeListTaskOutboxResponse = z.infer<typeof fileExchangeListTaskOutboxResponseSchema>;

export const fileExchangeGetInboundTransferStatusRequestSchema = z.object({
	idempotencyKey: z.string().min(1).max(200),
	targetKind: fileExchangeTargetKindSchema.optional(),
	targetTaskId: z.string().min(1).optional(),
});
export type FileExchangeGetInboundTransferStatusRequest = z.infer<
	typeof fileExchangeGetInboundTransferStatusRequestSchema
>;

export const fileExchangeGetInboundTransferStatusResponseSchema = z.object({
	ok: z.literal(true),
	found: z.boolean(),
	manifest: fileExchangeInboxManifestSchema.nullable(),
});
export type FileExchangeGetInboundTransferStatusResponse = z.infer<
	typeof fileExchangeGetInboundTransferStatusResponseSchema
>;

export const fileExchangeSendToPeerRequestSchema = z
	.object({
		sourceTaskId: z.string().min(1).optional(),
		sourcePaths: z.array(z.string().min(1)).min(1),
		targetInstance: z.string().min(1),
		targetWorkspaceId: z.string().min(1),
		targetKind: fileExchangeTargetKindSchema.default("task_inbox"),
		targetTaskId: z.string().min(1).optional(),
		expectedTargetTaskIncarnationCreatedAtEpochMs: z.number().int().positive().optional(),
		label: z.string().max(160).optional(),
		note: z.string().max(1000).optional(),
		idempotencyKey: z.string().min(1).max(200).optional(),
		strictNoSkip: z.boolean().optional(),
		pinned: z.boolean().optional(),
		notify: z.boolean().optional(),
	})
	.superRefine((value, ctx) => {
		if (value.targetKind === "task_inbox" && !value.targetTaskId) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["targetTaskId"],
				message: "发送到远端 task_inbox 时必须提供 targetTaskId。",
			});
		}
	});
export type FileExchangeSendToPeerRequest = z.infer<typeof fileExchangeSendToPeerRequestSchema>;

export const fileExchangeSendToPeerResponseSchema = z.object({
	ok: z.literal(true),
	deduplicated: z.boolean(),
	targetInstanceId: z.string().min(1),
	targetInstanceDisplayName: z.string().min(1),
	manifest: fileExchangeInboxManifestSchema,
	skippedEntries: z.array(fileExchangeSkippedEntrySchema),
	notified: z.boolean().optional(),
	notificationError: z.string().nullable().optional(),
});
export type FileExchangeSendToPeerResponse = z.infer<typeof fileExchangeSendToPeerResponseSchema>;

export const fileExchangePullFromPeerRequestSchema = z
	.object({
		sourceInstance: z.string().min(1),
		sourceWorkspaceId: z.string().min(1),
		sourceTaskId: z.string().min(1),
		packageId: fileExchangeIdSchema,
		targetKind: fileExchangeTargetKindSchema.default("task_inbox"),
		targetTaskId: z.string().min(1).optional(),
		expectedTargetTaskIncarnationCreatedAtEpochMs: z.number().int().positive().optional(),
		idempotencyKey: z.string().min(1).max(200).optional(),
		note: z.string().max(1000).optional(),
		pinned: z.boolean().optional(),
	})
	.superRefine((value, ctx) => {
		if (value.targetKind === "task_inbox" && !value.targetTaskId) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["targetTaskId"],
				message: "拉取到本机 task_inbox 时必须提供 targetTaskId。",
			});
		}
	});
export type FileExchangePullFromPeerRequest = z.infer<typeof fileExchangePullFromPeerRequestSchema>;

export const fileExchangePullFromPeerResponseSchema = z.object({
	ok: z.literal(true),
	deduplicated: z.boolean(),
	sourceInstanceId: z.string().min(1),
	sourceInstanceDisplayName: z.string().min(1),
	resumedByteRanges: z.number().int().nonnegative(),
	manifest: fileExchangeInboxManifestSchema,
});
export type FileExchangePullFromPeerResponse = z.infer<typeof fileExchangePullFromPeerResponseSchema>;
