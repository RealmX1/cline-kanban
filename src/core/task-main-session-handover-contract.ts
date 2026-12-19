import { z } from "zod";

export const taskMainSessionHandoverAgentIdSchema = z.enum([
	"antigravity",
	"claude",
	"codex",
	"cursor",
	"droid",
	"kiro",
	"kimi",
	"omp",
]);
export type TaskMainSessionHandoverAgentId = z.infer<typeof taskMainSessionHandoverAgentIdSchema>;
export const taskMainSessionHandoverExistingPeerAgentIdSchema = z.enum([
	"antigravity",
	"claude",
	"codex",
	"cursor",
	"kimi",
	"omp",
]);
export const taskMainSessionHandoverContextInheritanceModeSchema = z.enum([
	"fresh_context_with_handover_material",
	"fresh_context_with_initial_prompt",
	"fork_complete_native_conversation",
]);
export type TaskMainSessionHandoverContextInheritanceMode = z.infer<
	typeof taskMainSessionHandoverContextInheritanceModeSchema
>;

// 旧客户端可能在已有会话上附带新建选项，沿用忽略行为。原题草稿必须明确指定新目标。
const ignoredExistingTargetContextMode = z
	.unknown()
	.refine((mode) => mode !== "fresh_context_with_initial_prompt", "按原题交接必须新建会话。")
	.transform(() => undefined)
	.optional();

export const taskMainSessionHandoverDestinationSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("new_agent_session"),
		agentId: taskMainSessionHandoverAgentIdSchema,
		contextInheritanceMode: taskMainSessionHandoverContextInheritanceModeSchema.optional(),
	}),
	z.object({
		kind: z.literal("new_codex_session"),
		contextInheritanceMode: taskMainSessionHandoverContextInheritanceModeSchema
			.exclude(["fresh_context_with_initial_prompt"])
			.optional(),
	}),
	z.object({
		kind: z.literal("existing_codex_session"),
		contextInheritanceMode: ignoredExistingTargetContextMode,
		taskConversationSessionId: z.string().min(1),
	}),
	z.object({
		kind: z.literal("existing_agent_session"),
		contextInheritanceMode: ignoredExistingTargetContextMode,
		agentId: taskMainSessionHandoverExistingPeerAgentIdSchema,
		taskConversationSessionId: z.string().min(1),
	}),
]);

export type TaskMainSessionHandoverDestination = z.infer<typeof taskMainSessionHandoverDestinationSchema>;
export function isInitialPromptHandover(destination: TaskMainSessionHandoverDestination): boolean {
	return (
		destination.kind === "new_agent_session" &&
		destination.contextInheritanceMode === "fresh_context_with_initial_prompt"
	);
}
export function resolveTaskMainSessionHandoverTargetAgentId(
	destination: TaskMainSessionHandoverDestination,
): TaskMainSessionHandoverAgentId {
	return destination.kind === "new_agent_session" || destination.kind === "existing_agent_session"
		? destination.agentId
		: "codex";
}
export function isTaskMainSessionHandoverExistingTarget(
	destination: TaskMainSessionHandoverDestination,
): destination is Extract<TaskMainSessionHandoverDestination, { taskConversationSessionId: string }> {
	return destination.kind === "existing_codex_session" || destination.kind === "existing_agent_session";
}
export const taskMainSessionHandoverPromptModeSchema = z.enum(["send_handover_report", "clean_switch_without_prompt"]);
export type TaskMainSessionHandoverPromptMode = z.infer<typeof taskMainSessionHandoverPromptModeSchema>;

export const taskMainSessionHandoverMaterialSelectionSchema = z.object({
	includeTaskPrompt: z.boolean().default(true),
	includeCurrentWorkPhaseGoal: z.boolean().default(true),
	includePlanReferences: z.boolean().default(true),
	excludedPlanReferencePaths: z.array(z.string().min(1)).optional(),
	includeEmbeddedPlanReferences: z.boolean().default(true),
	includeTranscriptReferences: z.boolean().default(true),
	includeLastAgentMessage: z.boolean().default(true),
	includeWorkspaceGitState: z.boolean().default(true),
	includeUserIntentContext: z.boolean().default(true),
	includeMissingMaterialDescriptions: z.boolean().default(true),
});
export type TaskMainSessionHandoverMaterialSelection = z.infer<typeof taskMainSessionHandoverMaterialSelectionSchema>;

export interface NormalizedTaskMainSessionHandoverMaterialSelection {
	includeTaskPrompt: boolean;
	includeCurrentWorkPhaseGoal: boolean;
	includePlanReferences: boolean;
	excludedPlanReferencePaths: string[];
	includeEmbeddedPlanReferences: boolean;
	includeTranscriptReferences: boolean;
	includeLastAgentMessage: boolean;
	includeWorkspaceGitState: boolean;
	includeUserIntentContext: boolean;
	includeMissingMaterialDescriptions: boolean;
}

export const HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER = "{{HANDOVER_MD_PATH}}";

export const DEFAULT_TASK_MAIN_SESSION_HANDOVER_MATERIAL_SELECTION: NormalizedTaskMainSessionHandoverMaterialSelection =
	{
		includeTaskPrompt: true,
		includeCurrentWorkPhaseGoal: true,
		includePlanReferences: true,
		excludedPlanReferencePaths: [],
		includeEmbeddedPlanReferences: true,
		includeTranscriptReferences: true,
		includeLastAgentMessage: true,
		includeWorkspaceGitState: true,
		includeUserIntentContext: true,
		includeMissingMaterialDescriptions: true,
	};

export function isTaskMainSessionHandoverCleanSwitchWithoutPrompt(input: {
	handoverPromptMode?: TaskMainSessionHandoverPromptMode;
}): boolean {
	return input.handoverPromptMode === "clean_switch_without_prompt";
}

export function normalizeTaskMainSessionHandoverCustomReportPromptBody(body: string): string {
	return body.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trimEnd();
}

export function normalizeTaskMainSessionHandoverMaterialSelection(
	selection?: Partial<TaskMainSessionHandoverMaterialSelection> | null,
): NormalizedTaskMainSessionHandoverMaterialSelection {
	const excludedPlanReferencePaths = Array.from(
		new Set((selection?.excludedPlanReferencePaths ?? []).map((entry) => entry.trim()).filter(Boolean)),
	);
	return {
		includeTaskPrompt: selection?.includeTaskPrompt ?? true,
		includeCurrentWorkPhaseGoal: selection?.includeCurrentWorkPhaseGoal ?? true,
		includePlanReferences: selection?.includePlanReferences ?? true,
		excludedPlanReferencePaths,
		includeEmbeddedPlanReferences: selection?.includeEmbeddedPlanReferences ?? true,
		includeTranscriptReferences: selection?.includeTranscriptReferences ?? true,
		includeLastAgentMessage: selection?.includeLastAgentMessage ?? true,
		includeWorkspaceGitState: selection?.includeWorkspaceGitState ?? true,
		includeUserIntentContext: selection?.includeUserIntentContext ?? true,
		includeMissingMaterialDescriptions: selection?.includeMissingMaterialDescriptions ?? true,
	};
}

export function isTaskMainSessionHandoverMaterialSelectionDefault(
	selection?: Partial<TaskMainSessionHandoverMaterialSelection> | null,
): boolean {
	const normalized = normalizeTaskMainSessionHandoverMaterialSelection(selection);
	return (
		normalized.includeTaskPrompt &&
		normalized.includeCurrentWorkPhaseGoal &&
		normalized.includePlanReferences &&
		normalized.excludedPlanReferencePaths.length === 0 &&
		normalized.includeEmbeddedPlanReferences &&
		normalized.includeTranscriptReferences &&
		normalized.includeLastAgentMessage &&
		normalized.includeWorkspaceGitState &&
		normalized.includeUserIntentContext &&
		normalized.includeMissingMaterialDescriptions
	);
}

export function buildDefaultTaskMainSessionHandoverReportPromptBody(
	selection?: Partial<TaskMainSessionHandoverMaterialSelection> | null,
): string {
	const normalized = normalizeTaskMainSessionHandoverMaterialSelection(selection);
	const primaryParts: string[] = [];
	if (normalized.includeTaskPrompt) {
		primaryParts.push("任务需求", "用户约束");
	}
	if (normalized.includePlanReferences || normalized.includeEmbeddedPlanReferences) {
		primaryParts.push("计划引用");
	}
	if (normalized.includeLastAgentMessage) {
		primaryParts.push("前任最后一条消息");
	}
	const supplementalParts: string[] = [];
	if (normalized.includeTranscriptReferences) {
		supplementalParts.push("transcript");
	}
	if (normalized.includeWorkspaceGitState) {
		supplementalParts.push("当前工作区");
	}
	const supplementalClause =
		supplementalParts.length > 0
			? `需要补充证据时按需读取${supplementalParts[0] === "transcript" ? ` ${supplementalParts.join(" 与")}` : supplementalParts.join("与")}`
			: "";
	const readingGuidanceLine =
		primaryParts.length > 0 && supplementalClause
			? `读取其中的${primaryParts.join("、")}；${supplementalClause}。`
			: primaryParts.length > 0
				? `读取其中的${primaryParts.join("、")}。`
				: supplementalClause
					? `${supplementalClause}。`
					: null;
	return [
		"你现在接任本任务的 Main Session。此前作为协作会话的职责限制已被本次明确交接取代。",
		`先读取持久交接材料：${HANDOVER_MATERIAL_FILE_PATH_PLACEHOLDER}。`,
		...(readingGuidanceLine ? [readingGuidanceLine] : []),
		"此次只做只读梳理，不编辑文件、不提交、不部署、不自动运行 RVF，也不自行继续实施。",
		"用简体中文汇报三部分：计划总览、已经实现、有待进行。区分有证据的事实、未完成事项与未知项，不把前任声称完成当作已验证。",
		"汇报之后等待用户下一条消息。交接不是重新授权旧计划的实施，也不表示用户批准了任何未确认的计划。",
	].join("\n");
}

export function isTaskMainSessionHandoverNativeForkRequested(destination: TaskMainSessionHandoverDestination): boolean {
	return (
		!isTaskMainSessionHandoverExistingTarget(destination) &&
		destination.contextInheritanceMode === "fork_complete_native_conversation"
	);
}

export const taskMainSessionHandoverMaterialSchema = z.object({
	taskTitle: z.string(),
	taskPrompt: z.string(),
	sourceTaskConversationSessionId: z.string(),
	sourceAgentId: z.string(),
	sourceNativeConversationSessionId: z.string().nullable(),
	workspacePath: z.string(),
	currentWorkPhaseGoal: z.string().nullable(),
	planReferences: z.array(
		z.object({
			absolutePath: z.string(),
			approvalStatus: z.enum(["approved", "unconfirmed"]),
			evidenceDescription: z.string(),
		}),
	),
	embeddedPlanReferences: z
		.array(
			z.object({
				text: z.string(),
				sourceReference: z.string(),
				approvalStatus: z.literal("unconfirmed"),
			}),
		)
		.optional(),
	transcriptReferences: z.array(z.string()),
	lastAgentMessage: z.object({ text: z.string(), sourceReference: z.string() }).nullable(),
	workspaceGitStatus: z.string().nullable(),
	workspaceHeadCommit: z.string().nullable(),
	missingMaterialDescriptions: z.array(z.string()),
	userContextNotes: z.string(),
	userIntentContext: z
		.object({
			providerName: z.string(),
			providerAvailability: z.enum(["available", "unavailable"]),
			asOf: z.number(),
			workUnitReference: z.object({
				workspaceId: z.string(),
				taskId: z.string(),
				taskIncarnationCreatedAtEpochMs: z.number(),
			}),
			conversationSessionReferences: z.array(
				z.object({
					taskConversationSessionId: z.string(),
					agentId: z.string().nullable(),
					nativeConversationSessionId: z.string().nullable(),
				}),
			),
			userIntentContextText: z.string().nullable(),
			sourceReferences: z.array(z.string()),
			missingContextParts: z.array(z.string()),
		})
		.optional(),
});
export type TaskMainSessionHandoverMaterial = z.infer<typeof taskMainSessionHandoverMaterialSchema>;

export const taskMainSessionHandoverRecoveryReceiptReferenceSchema = z.object({
	requestId: z.string().uuid(),
	replacedTargetTaskConversationSessionId: z.string().min(1),
	replacementTargetTaskConversationSessionId: z.string().min(1),
	previousReportDeliveryAttempt: z.number().int().nonnegative(),
	receiptFilePath: z.string().min(1),
	createdAt: z.number(),
});

export const taskMainSessionHandoverReportAcceptanceProbeSchema = z.object({
	targetAgentId: taskMainSessionHandoverAgentIdSchema.optional(),
	nativeSessionId: z.string(),
	workingDirectoryPath: z.string(),
	transcriptPath: z.string().nullable(),
	codexConversationStorageHomeDirectoryPath: z.string().optional(),
	nativeHistoryCursor: z.string().nullable(),
	transcriptHistoryCursor: z.string().nullable(),
	seenNativeHistoryCursors: z.array(z.string()),
	historicalAcceptanceEvidence: z
		.object({
			sourceReference: z.string(),
			observedAt: z.number(),
		})
		.nullable(),
});
export type TaskMainSessionHandoverReportAcceptanceProbe = z.infer<
	typeof taskMainSessionHandoverReportAcceptanceProbeSchema
>;

export const taskMainSessionHandoverExistingTargetBindingSchema = z.object({
	workspaceId: z.string().min(1),
	workspaceTaskId: z.string().min(1),
	taskConversationSessionId: z.string().min(1),
	agentId: taskMainSessionHandoverExistingPeerAgentIdSchema,
	nativeSessionId: z.string().min(1),
	workingDirectoryPath: z.string().min(1),
	sessionTransport: z.enum(["pty_terminal", "acp_stdio_subprocess"]),
	// 加性可选，兼容尚未冻结会话模式的旧绑定；新绑定显式保存缺省 operational。
	taskConversationMode: z.enum(["operational", "exploratory"]).optional(),
	// 保存完整 JSON 快照，避免与 api-contract 的启动设置 schema 形成运行时循环依赖。
	launchSettingsSnapshot: z.record(z.string(), z.unknown()).nullable(),
	codexConversationStorageHomeDirectoryPath: z.string().optional(),
});
export type TaskMainSessionHandoverExistingTargetBinding = z.infer<
	typeof taskMainSessionHandoverExistingTargetBindingSchema
>;

export const taskMainSessionHandoverAutomaticRecoverySchema = z.object({
	classification: z.enum(["waiting_for_machine_evidence", "execution_prohibited", "human_decision_required"]),
	stage: z.enum(["stopping_blocking_sessions", "preparing_target_session", "confirming_report_acceptance"]),
	reason: z.string(),
	evidenceFingerprint: z.string(),
	attemptCount: z.number().int().nonnegative(),
	lastAttemptAt: z.number(),
	nextAttemptAt: z.number().nullable(),
	recheckCondition: z.string(),
	reportAcceptanceScanPendingContinuation: z.boolean().optional(),
	reportAcceptanceScanVisitedCursorPairs: z.array(z.string()).optional(),
});

const taskMainSessionHandoverBusySessionStrategySchema = z.enum(["wait_until_ready", "interrupt_blocking_sessions"]);

const taskMainSessionHandoverSessionInterruptionSchema = z.object({
	taskConversationSessionId: z.string(),
	agentId: taskMainSessionHandoverAgentIdSchema,
	nativeSessionId: z.string().nullable(),
	workingDirectoryPath: z.string().nullable(),
	runtimeSessionIncarnationId: z.string().nullable(),
	pid: z.number().nullable(),
	startedAt: z.number().nullable(),
	agentResponseGenerationTurnSequence: z.number().optional(),
	promptSubmissionAttemptedAtMs: z.number().nullable().optional(),
	stopAttemptCount: z.number().int().nonnegative(),
	lastStopAttemptAtMs: z.number().nullable(),
	confirmedStoppedAtMs: z.number().nullable(),
	lastError: z.string().nullable(),
});

const initialPromptVersionSchema = z.string().regex(/^[a-f0-9]{64}$/u);

// 正文写持久交接目录；卡片只保存小型控制记录，以免热路径反复广播整份 transcript。
const handoverRecordSchema = z.object({
	handoverId: z.string(),
	initialPromptSnapshot: z
		.object({
			version: initialPromptVersionSchema,
			taskCreatedAt: z.number(),
			workspacePath: z.string().min(1),
		})
		.optional(),
	sourceTaskConversationSessionId: z.string(),
	targetTaskConversationSessionId: z.string(),
	destination: taskMainSessionHandoverDestinationSchema,
	// 旧记录缺省等待，绝不能在升级后隐式取得中断权限。
	busySessionHandoverStrategy: taskMainSessionHandoverBusySessionStrategySchema.optional(),
	blockingSessionInterruptionRequests: z.array(taskMainSessionHandoverSessionInterruptionSchema).optional(),
	existingTargetSessionBinding: taskMainSessionHandoverExistingTargetBindingSchema.optional(),
	status: z.enum([
		"waiting_for_sessions_to_stop",
		"report_delivery_pending",
		"awaiting_user_message",
		"failed",
		"cancelled",
		"completed",
	]),
	createdAt: z.number(),
	updatedAt: z.number(),
	userContextNotes: z.string(),
	additionalPlanReferencePaths: z.array(z.string()),
	// 省略时向后兼容旧行为，等价于 send_handover_report。
	handoverPromptMode: taskMainSessionHandoverPromptModeSchema.optional(),
	materialSelection: taskMainSessionHandoverMaterialSelectionSchema.optional(),
	customReportPromptBody: z.string().optional(),
	includeCodexPlanPrefix: z.boolean().optional(),
	startNewTargetInPlanMode: z.boolean().optional(),
	modelId: z.string().trim().min(1).optional(),
	materialDirectoryPath: z.string().nullable(),
	errorMessage: z.string().nullable(),
	// 在产生任何投递副作用之前持久化；崩溃后的不确定投递不自动重放。
	reportDeliveryStartedAt: z.number().nullable(),
	reportDeliveryAttempt: z.number().int().nonnegative().default(0),
	// 固定已核验的首发进程事实，原始输入的接受回执仍由原启动操作补查。
	verifiedBacklogLaunchOperationId: z.string().uuid().optional(),
	targetSessionStartupCompletedAt: z.number().optional(),
	recoveryReceipts: z.array(taskMainSessionHandoverRecoveryReceiptReferenceSchema).optional(),
	nativeForkPreparationReceiptPath: z.string().optional(),
	automaticRecovery: taskMainSessionHandoverAutomaticRecoverySchema.optional(),
	reportAcceptanceProbe: taskMainSessionHandoverReportAcceptanceProbeSchema.optional(),
	inputAwaitingCorrelatedProcessingHook: z
		.object({
			promptSha256: z.string(),
			inputKind: z.enum(["handover_report", "human_followup"]),
			runtimeSessionIncarnationId: z.string(),
			submittedAt: z.number(),
			submittedHookEventId: z.string(),
		})
		.optional(),
	reportCorrelatedProcessingAcceptanceEvidence: z
		.object({
			promptSha256: z.string(),
			runtimeSessionIncarnationId: z.string(),
			submittedHookEventId: z.string(),
			processingHookEventId: z.string(),
			observedAt: z.number(),
		})
		.optional(),
	reportNativeIdentityCaptureBinding: z
		.object({
			targetAgentId: taskMainSessionHandoverAgentIdSchema.optional(),
			runtimeSessionIncarnationId: z.string(),
			workingDirectoryPath: z.string(),
			codexConversationStorageHomeDirectoryPath: z.string().optional(),
			preparedAt: z.number(),
		})
		.optional(),
	failureHistory: z.array(z.object({ occurredAt: z.number(), message: z.string() })).optional(),
});
export const taskMainSessionHandoverRecordSchema = handoverRecordSchema.extend({
	// 重新交接只在等待切主期间保留一层。取消等待应恢复原暂停，不能放行自动操作。
	previousInitialPromptWait: handoverRecordSchema.optional(),
});
export type TaskMainSessionHandoverRecord = z.infer<typeof taskMainSessionHandoverRecordSchema>;

export const taskMainSessionHandoverPrepareRequestSchema = z.object({ taskId: z.string().min(1) });
export const taskMainSessionHandoverCancelRequestSchema = z.object({
	finishInitialPromptWait: z.literal(true).optional(),
	taskId: z.string().min(1),
	expectedHandoverId: z.string().min(1).optional(),
});
export type TaskMainSessionHandoverCancelRequest = z.infer<typeof taskMainSessionHandoverCancelRequestSchema>;
export const taskMainSessionHandoverRetryRequestSchema = z.object({
	taskId: z.string().min(1),
	expectedHandoverId: z.string().min(1).optional(),
	// CLI 与跨实例护栏：设为 true 时拒绝重试包含 interrupt_blocking_sessions 的失败交接。
	forbidInterruptBlockingSessions: z.boolean().optional(),
});
export type TaskMainSessionHandoverRetryRequest = z.infer<typeof taskMainSessionHandoverRetryRequestSchema>;
const handoverBlockers = z.array(
	z.object({
		taskConversationSessionId: z.string(),
		reason: z.enum(["generating", "awaiting_explicit_user_decision", "awaiting_state_verification"]),
		description: z.string(),
		interruptionFingerprint: z.string().optional(),
	}),
);
const confirmedInterruptionFingerprints = z.array(z.string().min(1)).min(1).max(2);
export const taskMainSessionHandoverInterruptRequestSchema = z.object({
	taskId: z.string().min(1),
	expectedTaskIncarnationCreatedAtEpochMs: z.number(),
	expectedHandoverId: z.string().min(1),
	confirmedInterruptionFingerprints,
});
export type TaskMainSessionHandoverInterruptRequest = z.infer<typeof taskMainSessionHandoverInterruptRequestSchema>;
export const taskMainSessionHandoverRequestSchema = z
	.object({
		taskId: z.string().min(1),
		expectedTaskIncarnationCreatedAtEpochMs: z.number().optional(),
		confirmedInterruptionFingerprints: confirmedInterruptionFingerprints.optional(),
		expectedMainTaskConversationSessionId: z.string().min(1),
		requestId: z.string().uuid(),
		expectedInitialPromptVersion: initialPromptVersionSchema.optional(),
		destination: taskMainSessionHandoverDestinationSchema,
		busySessionHandoverStrategy: taskMainSessionHandoverBusySessionStrategySchema.optional(),
		// 省略时向后兼容既有调用方，按 send_handover_report 处理。
		handoverPromptMode: taskMainSessionHandoverPromptModeSchema.optional(),
		materialSelection: taskMainSessionHandoverMaterialSelectionSchema.optional(),
		customReportPromptBody: z.string().optional(),
		includeCodexPlanPrefix: z.boolean().optional(),
		startNewTargetInPlanMode: z.boolean().optional(),
		modelId: z.string().trim().min(1).optional(),
		userContextNotes: z.string().default(""),
		additionalPlanReferencePaths: z.array(z.string().min(1)).default([]),
	})
	.refine(
		(input) =>
			isInitialPromptHandover(input.destination)
				? input.expectedInitialPromptVersion !== undefined &&
					input.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
					input.handoverPromptMode === undefined &&
					input.customReportPromptBody === undefined &&
					input.includeCodexPlanPrefix === undefined &&
					input.materialSelection === undefined &&
					!input.userContextNotes &&
					!input.additionalPlanReferencePaths.length
				: input.expectedInitialPromptVersion === undefined,
		"按原题交接需要本次预览，且不能附加材料或汇报设置。",
	);
export type TaskMainSessionHandoverRequest = z.infer<typeof taskMainSessionHandoverRequestSchema>;

export const taskMainSessionHandoverRecoverWithNewAgentSessionRequestSchema = z.object({
	taskId: z.string().min(1),
	expectedHandoverId: z.string().min(1),
	expectedReportDeliveryAttempt: z.number().int().nonnegative(),
	requestId: z.string().uuid(),
	acknowledgePossibleDuplicateReport: z.literal(true),
});
export type TaskMainSessionHandoverRecoverWithNewAgentSessionRequest = z.infer<
	typeof taskMainSessionHandoverRecoverWithNewAgentSessionRequestSchema
>;
export const taskMainSessionHandoverRecoverWithNewCodexSessionRequestSchema =
	taskMainSessionHandoverRecoverWithNewAgentSessionRequestSchema;
export type TaskMainSessionHandoverRecoverWithNewCodexSessionRequest =
	TaskMainSessionHandoverRecoverWithNewAgentSessionRequest;

export const taskMainSessionHandoverRecoveryReceiptSchema =
	taskMainSessionHandoverRecoveryReceiptReferenceSchema.extend({
		taskId: z.string().min(1),
		previousHandoverRecord: taskMainSessionHandoverRecordSchema,
	});

export const taskMainSessionHandoverPrepareResponseSchema = z.object({
	material: taskMainSessionHandoverMaterialSchema,
	initialPromptPreview: z
		.object({
			version: initialPromptVersionSchema,
			taskCreatedAt: z.number(),
			startInPlanMode: z.boolean(),
			imageNames: z.array(z.string()),
		})
		.optional(),
	mainTaskConversationSessionId: z.string(),
	codexPeerTaskConversationSessionIds: z.array(z.string()),
	existingPeerCandidates: z
		.array(
			z.object({
				taskConversationSessionId: z.string(),
				agentId: taskMainSessionHandoverExistingPeerAgentIdSchema,
				displayName: z.string(),
				available: z.boolean(),
				unavailableReason: z.string().nullable(),
			}),
		)
		.optional(),
	busyTaskConversationSessionIds: z.array(z.string()),
	blockingConversationSessions: handoverBlockers.optional(),
	canInterruptBlockingSessions: z.boolean().optional(),
	targetAgentCapabilities: z
		.array(
			z.object({
				agentId: taskMainSessionHandoverAgentIdSchema,
				label: z.string(),
				installationStatus: z.enum(["installed", "not_installed", "unknown"]),
				initialPromptPermissionMode: z.string().optional(),
				initialPromptUnavailableReason: z.string().optional(),
				supportsModelOverride: z.boolean().optional(),
				completeNativeConversationForkAvailability: z.object({
					available: z.boolean(),
					unavailableReason: z.string().nullable(),
				}),
			}),
		)
		.optional(),
	completeNativeConversationForkAvailability: z
		.object({
			available: z.boolean(),
			unavailableReason: z.string().nullable(),
		})
		.optional(),
});
export type TaskMainSessionHandoverPrepareResponse = z.infer<typeof taskMainSessionHandoverPrepareResponseSchema>;

export const taskMainSessionHandoverStatusResponseSchema = z.object({
	canFinishInitialPromptWait: z.boolean().optional(),
	record: taskMainSessionHandoverRecordSchema.nullable(),
	blockingConversationSessions: handoverBlockers.optional(),
	canInterruptBlockingSessions: z.boolean().optional(),
	recoveryAvailability: z
		.object({
			canRetryUndeliveredReport: z.boolean(),
			canRecreateCodexSession: z.boolean(),
			canRecreateAgentSession: z.boolean().optional(),
			terminalDeliveryFailureReason: z.string().nullable(),
			blockReason: z.string().nullable(),
		})
		.optional(),
});
export type TaskMainSessionHandoverStatusResponse = z.infer<typeof taskMainSessionHandoverStatusResponseSchema>;

export function isTaskMainSessionHandoverSuspendingAutomaticActions(card: {
	taskMainSessionHandover?: TaskMainSessionHandoverRecord;
}): boolean {
	const status = card.taskMainSessionHandover?.status;
	return (
		status === "waiting_for_sessions_to_stop" ||
		status === "report_delivery_pending" ||
		status === "awaiting_user_message" ||
		status === "failed"
	);
}
