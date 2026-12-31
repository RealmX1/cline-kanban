import { z } from "zod";

export const agentSessionPtyHostStartupDecisionSchema = z.object({
	agentSessionPtyHostModeEnabled: z.boolean(),
	canAdoptExistingHostedSessions: z.boolean(),
	disabledReason: z
		.enum([
			"persistent_preference_disabled",
			"environment_override_disabled",
			"invalid_environment_override",
			"runtime_port_auto_selected",
			"remote_host_mode",
			"unsupported_platform_win32",
			"electron_desktop_shell",
		])
		.nullable(),
	enablementPreferenceSource: z.enum(["environment_override", "persistent_preference", "default_enabled"]),
	effectiveStartupIntent: z.enum(["enabled", "disabled"]),
	persistentPreference: z.enum(["enabled", "disabled"]).nullable(),
	environmentOverride: z.string().nullable(),
});

export const macOSLoginSessionSchema = z.object({
	manager: z.enum(["Aqua", "Background", "other", "unknown"]),
	loginKeychain: z.enum(["settings_readable", "interaction_not_allowed", "unknown"]),
});

export const agentSessionPtyHostReadOnlyHostStatusSchema = z.object({
	macOSLoginSession: macOSLoginSessionSchema.optional(),
	hostProcessId: z.number().int().positive(),
	hostStartedAtEpochMs: z.number().nonnegative(),
	hostProcessInstanceId: z.string().nullable(),
	hostBuildIdentity: z.string(),
	hostLifecycleState: z.enum([
		"serving",
		"retiring_when_drained",
		"offline_termination_reserved_awaiting_acknowledgement_flush",
		"terminating_all_hosted_sessions",
	]),
	controllerProcessId: z.number().int().positive().nullable(),
	hostedSessions: z.array(
		z.object({
			hostedSessionKey: z.string(),
			workspaceId: z.string(),
			conversationSessionId: z.string(),
			hostedSessionKind: z.enum(["task_agent_session", "shell_session"]),
			processId: z.number().int().positive(),
			processStartedAtEpochMs: z.number().nonnegative(),
			exited: z.boolean(),
			adoptionRecordPresent: z.boolean(),
			outputEndByteOffset: z.number().nonnegative(),
		}),
	),
});
export type AgentSessionPtyHostReadOnlyHostStatus = z.infer<typeof agentSessionPtyHostReadOnlyHostStatusSchema>;

export const agentSessionPtyHostRecoveryProgressSchema = z.object({
	schemaVersion: z.literal(1),
	recoveryEvidenceFingerprint: z.string(),
	attemptsStarted: z.number().int().nonnegative(),
	retryBudgetStartedAtEpochMs: z.number().nonnegative(),
	retryBudgetExpiresAtEpochMs: z.number().nonnegative(),
	nextCheckAtEpochMs: z.number().nullable(),
	recoveryCondition: z.enum(["retry_budget_remaining", "host_response_or_evidence_change", "ready"]),
	lastFailureMessage: z.string().nullable(),
	lastFailureMayHideHostedSessions: z.boolean(),
});
export type AgentSessionPtyHostRecoveryProgress = z.infer<typeof agentSessionPtyHostRecoveryProgressSchema>;

export const runtimePtySessionProcessOwnershipSchema = z.object({
	workspaceId: z.string(),
	conversationSessionId: z.string(),
	runtimeSessionIncarnationId: z.string().nullable(),
	nativeConversationSessionId: z.string().nullable(),
	mostRecentPromptSubmissionId: z.string().nullable().default(null),
	mostRecentNativePromptAcceptedAtEpochMs: z.number().nullable().default(null),
	currentRuntimeDeliveredHostedOutputEndByteOffset: z.number().nonnegative().nullable().default(null),
	processId: z.number().int().positive(),
	processStartedAtEpochMs: z.number().nullable(),
	ownership: z.enum(["independent_host", "runtime_process", "ownership_unknown"]),
	hostSocketPath: z.string().nullable(),
	hostedSessionKey: z.string().nullable(),
});
export type RuntimePtySessionProcessOwnership = z.infer<typeof runtimePtySessionProcessOwnershipSchema>;

const agentSessionPtyHostDiagnosticsStructureSchema = z.object({
	macOSLoginSession: macOSLoginSessionSchema.optional(),
	reportGeneratedAtEpochMs: z.number(),
	runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number().int().positive() }),
	runtimeProcessId: z.number().int().positive().nullable(),
	runtimeProcessStartTimeText: z.string().nullable(),
	runtimeLoadedEntrypointSha256: z.string().nullable().optional(),
	supportsBackgroundTaskCommandPresentation: z.boolean().optional(),
	runtimeLoadedEntrypointPath: z.string().nullable().optional(),
	runtimeNodeBinaryPath: z.string().nullable().optional(),
	runtimeReleaseLauncherPath: z.string().nullable().optional(),
	// 缺省表示旧 runtime。它不认识交接绑定，调用方不能靠追加字段约束它的布尔中断。
	enforcesAuthorizedUnretainableSessionHandoverBinding: z.boolean().optional(),
	// 已验收基线会报告上面的绑定字段，但没有专用 procedure。只有本 build 的在线诊断给出 true。
	acceptsPlannedHandoverRestartWithAuthorizedUnretainableSessions: z.boolean().optional(),
	runtimeProcessStatus: z.enum(["running", "offline", "unknown"]),
	startupDecision: agentSessionPtyHostStartupDecisionSchema.nullable(),
	configurationReadError: z.string().nullable(),
	configuredPersistentPreference: z.enum(["enabled", "disabled"]).nullable(),
	configuredPreferenceSource: z.enum(["persistent_preference", "default_enabled", "configuration_read_error"]),
	newSessionHostingMode: z.enum([
		"independent_host",
		"in_process_pty",
		"disabled",
		"unsupported",
		"ownership_unknown",
		"runtime_offline",
	]),
	currentGenerationSocketPath: z.string().nullable(),
	nextReadOnlyHostProbeAtEpochMs: z.number().nullable().default(null),
	recoveryProgress: agentSessionPtyHostRecoveryProgressSchema.nullable(),
	generations: z.array(
		z.object({
			socketPath: z.string(),
			observationSource: z.enum(["readonly_host_query", "own_controller_connection", "unavailable"]),
			readiness: z.enum(["ready", "not_listening", "unknown"]),
			failureMessage: z.string().nullable(),
			hostStatus: agentSessionPtyHostReadOnlyHostStatusSchema.nullable(),
		}),
	),
	runtimePtySessions: z.array(runtimePtySessionProcessOwnershipSchema),
	nonPtyAgentSessionsPreventingContinuity: z.array(
		z.object({
			workspaceId: z.string(),
			conversationSessionId: z.string(),
			processId: z.number().nullable(),
			sessionTransport: z.enum([
				"acp_stdio_subprocess",
				"codex_app_server_subprocess",
				"claude_agent_sdk_subprocess",
				"in_process_cline_sdk",
			]),
			// 交接前登记 owner 中断回执要用这两项。旧快照没有它们时保持缺省，不能把缺省当成另一代会话。
			nativeConversationSessionId: z.string().nullable().optional(),
			runtimeSessionIncarnationId: z.string().nullable().optional(),
		}),
	),
	pendingHostedSessionSpawnOwnership: z.array(
		z.object({
			hostedSessionKey: z.string(),
			workspaceId: z.string(),
			conversationSessionId: z.string(),
			socketPath: z.string(),
			attemptedAtEpochMs: z.number(),
			originalHostProcessId: z.number().int().positive().optional(),
			originalHostProcessStartTimeText: z.string().nullable().optional(),
			originalHostStartedAtEpochMs: z.number().optional(),
		}),
	),
});
export interface AgentSessionPtyHostDiagnostics extends z.infer<typeof agentSessionPtyHostDiagnosticsStructureSchema> {}
export const agentSessionPtyHostDiagnosticsSchema: z.ZodType<AgentSessionPtyHostDiagnostics> =
	agentSessionPtyHostDiagnosticsStructureSchema;

// 部署可能在升级另一版本。仅取发出告警必需的证据，单个宿主缺字段不影响其他进程。
const loginEvidence = z.object({ loginKeychain: z.string() }).optional().catch(undefined);
export const macOSLoginSessionReportSchema = z.object({
	runtimeProcessStatus: z.string().optional(),
	macOSLoginSession: loginEvidence,
	generations: z
		.array(
			z
				.object({
					readiness: z.string(),
					hostStatus: z
						.object({ hostProcessId: z.number().int().positive(), macOSLoginSession: loginEvidence })
						.nullable(),
				})
				.catch({ readiness: "unknown", hostStatus: null }),
		)
		.catch([]),
});

// tmux 在桌面新建时同样可显示 Background。仅明确拒绝交互才有告警依据。
export function macOSLoginSessionWarnings(report: z.infer<typeof macOSLoginSessionReportSchema>): string[] {
	const warnings: string[] = [];
	if (
		report.runtimeProcessStatus === "running" &&
		report.macOSLoginSession?.loginKeychain === "interaction_not_allowed"
	)
		warnings.push("运行时的登录钥匙串不允许交互。");
	for (const { readiness, hostStatus } of report.generations) {
		if (readiness === "ready" && hostStatus?.macOSLoginSession?.loginKeychain === "interaction_not_allowed")
			warnings.push(`PTY 宿主 PID ${hostStatus.hostProcessId} 的登录钥匙串不允许交互。`);
	}
	if (warnings.length)
		warnings.push(
			"gh 等依赖钥匙串的登录可能失败。请在受影响的会话中核对登录状态。重启运行时会保留已有 PTY 宿主，请单独核对新旧宿主。",
		);
	return warnings;
}
