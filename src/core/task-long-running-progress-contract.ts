import { z } from "zod";

export const MAX_AGENT_NATIVE_PLAN_ENTRIES = 50;
export const MAX_TASK_DELIVERY_OBJECTIVE_PHASES = 20;
export const MAX_TASK_DELIVERY_OBJECTIVES_PER_PHASE = 40;
export const MAX_TASK_DELIVERY_OBJECTIVES_TOTAL = 200;

export const runtimeAgentNativePlanEntryStatusSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);
export type RuntimeAgentNativePlanEntryStatus = z.infer<typeof runtimeAgentNativePlanEntryStatusSchema>;

export const runtimeAgentNativePlanEntrySchema = z.object({
	id: z.string().min(1).max(120).optional(),
	content: z.string().trim().min(1).max(200),
	status: runtimeAgentNativePlanEntryStatusSchema,
	priority: z.enum(["high", "medium", "low"]).optional(),
});
export type RuntimeAgentNativePlanEntry = z.infer<typeof runtimeAgentNativePlanEntrySchema>;

export const runtimeAgentNativePlanSourceSchema = z.enum([
	"acp_structured_plan",
	"claude_native_task_list",
	"claude_todo_write_tool",
	"codex_rollout_update_plan",
]);
export type RuntimeAgentNativePlanSource = z.infer<typeof runtimeAgentNativePlanSourceSchema>;

export const runtimeAgentNativePlanSnapshotSchema = z.object({
	source: runtimeAgentNativePlanSourceSchema,
	entries: z.array(runtimeAgentNativePlanEntrySchema).max(MAX_AGENT_NATIVE_PLAN_ENTRIES),
	observedAt: z.number(),
	owningKanbanTaskConversationSessionId: z.string().min(1),
	owningNativeConversationSessionId: z.string().min(1).nullable(),
	owningRuntimeSessionIncarnationId: z.string().nullable().optional(),
	turnSequence: z.number().int().nonnegative().optional(),
});
export type RuntimeAgentNativePlanSnapshot = z.infer<typeof runtimeAgentNativePlanSnapshotSchema>;

export const runtimeTaskDeliveryObjectiveStatusSchema = z.enum(["open", "blocked", "achieved", "dropped", "unknown"]);
export type RuntimeTaskDeliveryObjectiveStatus = z.infer<typeof runtimeTaskDeliveryObjectiveStatusSchema>;

export const runtimeTaskDeliveryObjectiveWriterRoleSchema = z.enum(["worker", "orchestrator", "user"]);
export type RuntimeTaskDeliveryObjectiveWriterRole = z.infer<typeof runtimeTaskDeliveryObjectiveWriterRoleSchema>;

export const runtimeTaskProgressEvidenceKindSchema = z.enum([
	"file_path",
	"visualization",
	"related_task",
	"external_workflow",
	"pdv",
	"command_execution",
	"finding",
	"other",
]);
export type RuntimeTaskProgressEvidenceKind = z.infer<typeof runtimeTaskProgressEvidenceKindSchema>;

export const runtimeTaskProgressEvidenceLinkSchema = z.object({
	label: z.string().trim().min(1).max(120),
	kind: runtimeTaskProgressEvidenceKindSchema,
	target: z.string().trim().min(1).max(500),
	readability: z.enum(["readable", "missing", "unknown"]).default("unknown"),
	summary: z.string().trim().max(300).optional(),
});
export type RuntimeTaskProgressEvidenceLink = z.infer<typeof runtimeTaskProgressEvidenceLinkSchema>;

export const runtimeTaskDeliveryObjectiveSchema = z.object({
	objectiveId: z.string().trim().min(1).max(120),
	title: z.string().trim().min(1).max(160),
	status: runtimeTaskDeliveryObjectiveStatusSchema,
	statusExplanation: z.string().trim().max(300).optional(),
	targetDeviceLabel: z.string().trim().min(1).max(80).optional(),
	evidenceRefs: z.array(runtimeTaskProgressEvidenceLinkSchema).max(8).optional(),
	writerRole: runtimeTaskDeliveryObjectiveWriterRoleSchema,
	createdAt: z.number(),
	updatedAt: z.number(),
});
export type RuntimeTaskDeliveryObjective = z.infer<typeof runtimeTaskDeliveryObjectiveSchema>;

export const runtimeTaskDeliveryObjectivePhaseSchema = z.object({
	phaseId: z.string().trim().min(1).max(120),
	title: z.string().trim().min(1).max(120),
	status: z.enum(["active", "archived"]),
	summary: z.string().trim().max(300).optional(),
	objectives: z.array(runtimeTaskDeliveryObjectiveSchema).max(MAX_TASK_DELIVERY_OBJECTIVES_PER_PHASE),
	createdAt: z.number(),
	updatedAt: z.number(),
	archivedAt: z.number().nullable().optional(),
});
export type RuntimeTaskDeliveryObjectivePhase = z.infer<typeof runtimeTaskDeliveryObjectivePhaseSchema>;

export const runtimeTaskDeliveryObjectiveMutationSchema = z.discriminatedUnion("action", [
	z
		.object({
			action: z.literal("upsert_phase"),
			phaseId: z.string().trim().min(1).max(120),
			title: z.string().trim().min(1).max(120),
			summary: z.string().trim().max(300).optional(),
		})
		.strict(),
	z
		.object({
			action: z.literal("archive_phase"),
			phaseId: z.string().trim().min(1).max(120),
			summary: z.string().trim().max(300).optional(),
		})
		.strict(),
	z
		.object({
			action: z.literal("reopen_phase"),
			phaseId: z.string().trim().min(1).max(120),
		})
		.strict(),
	z
		.object({
			action: z.literal("upsert_objective"),
			phaseId: z.string().trim().min(1).max(120).optional(),
			phaseTitle: z.string().trim().min(1).max(120).optional(),
			objectiveId: z.string().trim().min(1).max(120),
			title: z.string().trim().min(1).max(160),
			status: runtimeTaskDeliveryObjectiveStatusSchema,
			statusExplanation: z.string().trim().max(300).optional(),
			targetDeviceLabel: z.string().trim().min(1).max(80).nullable().optional(),
			evidenceRefs: z.array(runtimeTaskProgressEvidenceLinkSchema).max(8).optional(),
		})
		.strict(),
	z
		.object({
			action: z.literal("remove_objective"),
			phaseId: z.string().trim().min(1).max(120),
			objectiveId: z.string().trim().min(1).max(120),
		})
		.strict(),
]);
export type RuntimeTaskDeliveryObjectiveMutation = z.infer<typeof runtimeTaskDeliveryObjectiveMutationSchema>;

export const runtimeMutateTaskDeliveryObjectivesRequestSchema = z
	.object({
		taskId: z.string().min(1),
		expectedTaskCardUpdatedAt: z.number().finite(),
		writerRole: runtimeTaskDeliveryObjectiveWriterRoleSchema.default("worker"),
		mutations: z.array(runtimeTaskDeliveryObjectiveMutationSchema).min(1).max(20),
	})
	.strict();
export type RuntimeMutateTaskDeliveryObjectivesRequest = z.infer<
	typeof runtimeMutateTaskDeliveryObjectivesRequestSchema
>;

export const runtimeMutateTaskDeliveryObjectivesResponseSchema = z.object({
	ok: z.literal(true),
	taskId: z.string(),
	taskUpdatedAt: z.number(),
	phases: z.array(runtimeTaskDeliveryObjectivePhaseSchema),
});
export type RuntimeMutateTaskDeliveryObjectivesResponse = z.infer<
	typeof runtimeMutateTaskDeliveryObjectivesResponseSchema
>;

export const runtimeTaskProgressBlockingSeveritySchema = z.enum(["none", "waiting", "warning", "blocked"]);
export type RuntimeTaskProgressBlockingSeverity = z.infer<typeof runtimeTaskProgressBlockingSeveritySchema>;

// 跨项目与列表行轻摘要：序列化体积严格封顶 ≤200 UTF-8 bytes，只统计活跃 Phase 与高优阻塞信号。
export const runtimeTaskLongRunningProgressDigestSchema = z.object({
	t: z.number().int().nonnegative(), // activeObjTotal
	a: z.number().int().nonnegative(), // activeObjAchieved (explicit, excludes unknown/dropped)
	o: z.number().int().nonnegative(), // activeObjOpen
	b: z.number().int().nonnegative(), // activeObjBlocked
	ar: z.number().int().nonnegative(), // archivedPhases
	bg: z.number().int().nonnegative(), // activeBgRuns
	dv: z.number().int().nonnegative(), // parallelDevices
	s: runtimeTaskProgressBlockingSeveritySchema, // severity
	h: z.string().max(48).nullable(), // headline (UTF-8 budgeted so whole JSON <= 200B)
	lp: z.number().nullable(), // lastProgressAt
	u: z.boolean(), // hasUnknown
});
export type RuntimeTaskLongRunningProgressDigest = z.infer<typeof runtimeTaskLongRunningProgressDigestSchema>;

// Producer 可选写进 resultFile / progress 的标准结构化观测块（缺失字段一律显式投影为 unknown）。
export const taskCommandExecutionStructuredProgressSnapshotSchema = z.object({
	stage: z.string().trim().min(1).max(120).optional(),
	lastProgressAtEpochMs: z.number().finite().optional(),
	waitingOn: z.string().trim().min(1).max(160).optional(),
	blockingReason: z.string().trim().min(1).max(300).optional(),
	nextStep: z.string().trim().min(1).max(240).optional(),
	targetDeviceLabel: z.string().trim().min(1).max(80).optional(),
	versionOrSummary: z.string().trim().min(1).max(160).optional(),
	evidenceLinks: z.array(runtimeTaskProgressEvidenceLinkSchema).max(16).optional(),
});
export type TaskCommandExecutionStructuredProgressSnapshot = z.infer<
	typeof taskCommandExecutionStructuredProgressSnapshotSchema
>;

export const runtimeProjectedTaskCommandExecutionSchema = z.object({
	executionId: z.string(),
	// 旧端缺省时保持展开。已生成结果的命令仍可能保留 running 启动记录。
	activity: z.enum(["active", "waiting_for_result", "waiting_for_evidence", "history", "unknown"]).optional(),
	label: z.string(),
	targetDeviceLabel: z.string().nullable(),
	launchState: z.enum(["registered", "launching", "running", "exited", "unknown"]),
	businessDisposition: z
		.enum(["agent_review_ready", "agent_judgment_required", "machine_evidence_pending", "cancelled"])
		.nullable(),
	stage: z.string().nullable(),
	versionOrSummary: z.string().nullable(),
	startedAtEpochMs: z.number(),
	lastProgressAtEpochMs: z.number().nullable(),
	updatedAtEpochMs: z.number(),
	waitingOn: z.string().nullable(),
	blockingReason: z.string().nullable(),
	nextStep: z.string().nullable(),
	retry: z.object({
		attemptsUsed: z.number().int().nonnegative(),
		maxAttempts: z.number().int().nonnegative().nullable(),
		nextRetryAtEpochMs: z.number().nullable(),
		observationStatus: z.enum(["known", "unknown"]),
		recoveryAction: z.string().nullable(),
	}),
	resultDelivery: z
		.object({
			stage: z.string(),
			state: z.enum(["known_not_submitted", "submission_unknown", "native_accepted"]),
			attemptCount: z.number().int().nonnegative(),
			awaitingTransportReceipt: z.boolean(),
			confirmationTimedOut: z.boolean().optional(),
		})
		.nullable(),
	revokedAtEpochMs: z.number().nullable(),
	unprovenSupervisorRecovery: z
		.object({
			missingEvidence: z.string(),
			recoveryAction: z.string(),
			attemptsUsed: z.number().int().nonnegative(),
			maxAttempts: z.number().int().nonnegative(),
		})
		.nullable(),
	evidenceLinks: z.array(runtimeTaskProgressEvidenceLinkSchema),
	unknownFields: z.array(z.string()),
});
export type RuntimeProjectedTaskCommandExecution = z.infer<typeof runtimeProjectedTaskCommandExecutionSchema>;

export const runtimeTaskParallelDeviceProgressEntrySchema = z.object({
	deviceKey: z.string(),
	deviceLabel: z.string(),
	sourceKind: z.enum(["command_execution", "delivery_objective", "peer_related_task"]),
	status: z.enum(["running", "waiting", "blocked", "completed", "unknown", "offline"]),
	stage: z.string().nullable(),
	versionOrSummary: z.string().nullable(),
	lastProgressAtEpochMs: z.number().nullable(),
	waitingOrBlockingReason: z.string().nullable(),
	retrySummary: z.string().nullable(),
	relatedTaskRef: z
		.object({
			workspaceId: z.string(),
			taskId: z.string(),
			taskIncarnationCreatedAtEpochMs: z.number().optional(),
			instanceDisplayName: z.string().nullable(),
			column: z.string().nullable(),
			isUnverifiedPeerDeclaration: z.boolean().optional(),
		})
		.optional(),
});
export type RuntimeTaskParallelDeviceProgressEntry = z.infer<typeof runtimeTaskParallelDeviceProgressEntrySchema>;

export const runtimeTaskNativePlanProjectionViewSchema = z.object({
	protocolSupport: z.enum([
		"supported_active",
		"supported_empty",
		"protocol_unsupported",
		"peer_protocol_incompatible",
	]),
	protocolLabel: z.string(),
	unsupportedReason: z.string().nullable(),
	isHistorical: z.boolean(),
	staleReason: z.string().nullable(),
	observedAtEpochMs: z.number().nullable(),
	entries: z.array(runtimeAgentNativePlanEntrySchema),
});
export type RuntimeTaskNativePlanProjectionView = z.infer<typeof runtimeTaskNativePlanProjectionViewSchema>;

export const runtimeTaskVerifiedEvidenceSnapshotSchema = z.object({
	pdvItems: z.array(
		z.object({
			definitionId: z.string(),
			title: z.string(),
			kind: z.enum(["automated_script", "guided_manual"]),
			verified: z.boolean(),
			verifiedAtIso: z.string().nullable(),
			runStatus: z.string().nullable(),
			exitCode: z.number().nullable(),
			finishedAtIso: z.string().nullable(),
			outputExcerpt: z.string().nullable(),
		}),
	),
	externalWorkflow: z
		.object({
			pluginId: z.string(),
			runId: z.string(),
			availability: z.string().nullable(),
			businessStage: z.string().nullable(),
			executionQualification: z.string().nullable(),
			waitingReason: z.string().nullable(),
			observedAtEpochMs: z.number().nullable(),
			materialFilePaths: z.array(z.string()),
		})
		.nullable(),
	visualizations: z.array(
		z.object({
			artifactId: z.string(),
			title: z.string(),
			version: z.number().int().positive(),
			publishedAtEpochMs: z.number(),
		}),
	),
	findingsSummary: z.object({
		totalCount: z.number().int().nonnegative(),
		acceptedCount: z.number().int().nonnegative(),
		pendingCount: z.number().int().nonnegative(),
		recentItems: z.array(
			z.object({
				findingId: z.string(),
				title: z.string(),
				status: z.string(),
				provenanceCount: z.number().int().nonnegative(),
			}),
		),
	}),
	executionEvidenceLinks: z.array(runtimeTaskProgressEvidenceLinkSchema),
});
export type RuntimeTaskVerifiedEvidenceSnapshot = z.infer<typeof runtimeTaskVerifiedEvidenceSnapshotSchema>;

export const runtimeTaskLongRunningProgressSnapshotRequestSchema = z
	.object({
		taskId: z.string().min(1),
		expectedTaskIncarnationCreatedAtEpochMs: z.number().optional(),
	})
	.strict();
export type RuntimeTaskLongRunningProgressSnapshotRequest = z.infer<
	typeof runtimeTaskLongRunningProgressSnapshotRequestSchema
>;

export const runtimeTaskLongRunningProgressSnapshotResponseSchema = z.object({
	ok: z.literal(true),
	taskId: z.string(),
	workspaceId: z.string(),
	taskTitle: z.string(),
	taskDescription: z.string().nullable(),
	taskColumn: z.string().nullable(),
	taskIncarnationCreatedAtEpochMs: z.number(),
	taskCardUpdatedAt: z.number(),
	observedAtEpochMs: z.number(),
	freshness: z.object({
		status: z.enum(["live", "cached_offline", "stale_snapshot", "peer_protocol_incompatible"]),
		reason: z.string().nullable(),
		snapshotObservedAtEpochMs: z.number(),
	}),
	handoverAndRecovery: z.object({
		isHandoverInProgress: z.boolean(),
		handoverNote: z.string().nullable(),
		isPersistenceRecoveryActive: z.boolean(),
		persistenceRecoveryNote: z.string().nullable(),
		peerOwnershipTransferNote: z.string().nullable(),
		hasUnprovenSupervisorRecovery: z.boolean(),
	}),
	liveStatus: z.object({
		turnOwner: z.enum(["agent", "user"]).nullable(),
		liveness: z.enum(["live", "exited", "none", "failed", "interrupted", "retrying", "starting"]),
		userTurnKind: z.string().nullable(),
		agentId: z.string().nullable(),
		sessionTransport: z.string().nullable(),
		startedAtEpochMs: z.number().nullable(),
		lastRealProgressAtEpochMs: z.number().nullable(),
		lastHeartbeatAtEpochMs: z.number().nullable(),
		waitingOn: z.string().nullable(),
		blockingReason: z.string().nullable(),
		blockingSeverity: runtimeTaskProgressBlockingSeveritySchema,
		retrySummary: z.string().nullable(),
		nextStep: z.string().nullable(),
	}),
	nativePlan: runtimeTaskNativePlanProjectionViewSchema,
	turnProgress: z.object({
		currentTurnStartedAtEpochMs: z.number().nullable(),
		currentTurnEntries: z.array(
			z.object({
				progressEntryId: z.string(),
				progressText: z.string(),
				outcome: z.enum(["in_progress", "completed", "abandoned", "outcome_unknown"]),
				outcomeExplanation: z.string().optional(),
				recordedAt: z.number(),
				updatedAt: z.number(),
				isHistorical: z.boolean(),
			}),
		),
		earlierEntries: z.array(
			z.object({
				progressEntryId: z.string(),
				progressText: z.string(),
				outcome: z.enum(["in_progress", "completed", "abandoned", "outcome_unknown"]),
				outcomeExplanation: z.string().optional(),
				recordedAt: z.number(),
				updatedAt: z.number(),
				isHistorical: z.boolean(),
			}),
		),
		legacyFallbackGoal: z
			.object({
				goalText: z.string(),
				source: z.string(),
				updatedAt: z.number(),
				isHistorical: z.boolean(),
			})
			.nullable(),
	}),
	deliveryObjectivePhases: z.array(runtimeTaskDeliveryObjectivePhaseSchema),
	backgroundExecutions: z.array(runtimeProjectedTaskCommandExecutionSchema),
	parallelDevices: z.array(runtimeTaskParallelDeviceProgressEntrySchema),
	verifiedEvidence: runtimeTaskVerifiedEvidenceSnapshotSchema,
	digest: runtimeTaskLongRunningProgressDigestSchema,
});
export type RuntimeTaskLongRunningProgressSnapshotResponse = z.infer<
	typeof runtimeTaskLongRunningProgressSnapshotResponseSchema
>;
