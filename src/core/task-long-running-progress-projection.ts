import { usesStructuredConversationService } from "./agent-catalog";
import { resolveAgentCurrentWorkPhaseGoalForDisplay } from "./agent-current-work-phase-goal";
import { resolveAgentWorkProgressEntriesForDisplay } from "./agent-work-progress";
import type { RuntimeTaskSessionSummary } from "./api-contract";
import type { TaskCommandExecutionRecord } from "./task-command-execution-contract";
import {
	MAX_TASK_DELIVERY_OBJECTIVE_PHASES,
	MAX_TASK_DELIVERY_OBJECTIVES_PER_PHASE,
	MAX_TASK_DELIVERY_OBJECTIVES_TOTAL,
	type RuntimeAgentNativePlanSnapshot,
	type RuntimeProjectedTaskCommandExecution,
	type RuntimeTaskDeliveryObjectiveMutation,
	type RuntimeTaskDeliveryObjectivePhase,
	type RuntimeTaskLongRunningProgressDigest,
	type RuntimeTaskNativePlanProjectionView,
	type RuntimeTaskProgressBlockingSeverity,
	type RuntimeTaskProgressEvidenceLink,
	taskCommandExecutionStructuredProgressSnapshotSchema,
} from "./task-long-running-progress-contract";

const DEFAULT_PHASE_ID = "default";
const DEFAULT_PHASE_TITLE = "当前交付目标";
export const MAX_TASK_LONG_RUNNING_PROGRESS_DIGEST_UTF8_BYTES = 200;

function asRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readTrimmedString(record: Record<string, unknown> | null, keys: readonly string[]): string | null {
	if (!record) return null;
	for (const key of keys) {
		const raw = record[key];
		if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
	}
	return null;
}

function readFiniteNumber(record: Record<string, unknown> | null, keys: readonly string[]): number | null {
	if (!record) return null;
	for (const key of keys) {
		const raw = record[key];
		if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	}
	return null;
}

function summarizeFilePathLabel(filePath: string): string {
	const normalized = filePath.replace(/\\/gu, "/");
	const parts = normalized.split("/").filter(Boolean);
	return parts.slice(-2).join("/") || filePath;
}

function truncateStringToUtf8Bytes(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const encoder = new TextEncoder();
	if (encoder.encode(text).length <= maxBytes) return text;
	let result = "";
	let bytes = 0;
	for (const char of text) {
		const charBytes = encoder.encode(char).length;
		if (bytes + charBytes > maxBytes) break;
		result += char;
		bytes += charBytes;
	}
	return result;
}

function deriveLocalDeploymentAdapterFields(record: TaskCommandExecutionRecord): {
	stage: string | null;
	lastProgressAtEpochMs: number | null;
	waitingOn: string | null;
	blockingReason: string | null;
	nextStep: string | null;
	targetDeviceLabel: string | null;
	versionOrSummary: string | null;
	evidenceLinks: RuntimeTaskProgressEvidenceLink[];
} {
	const progress = asRecord(record.progress);
	const recovery = asRecord(record.recovery);
	const analysis = asRecord(progress?.analysis);
	const analysisRecovery = asRecord(analysis?.recovery);
	const operationalProgress = asRecord(analysis?.operationalProgress);
	const activeAction = asRecord(operationalProgress?.activeAction);
	const targetStageBudget = asRecord(operationalProgress?.targetStageBudget);
	const acceptedEffects = asRecord(operationalProgress?.acceptedEffects);
	const opSourceValidation = asRecord(operationalProgress?.sourceValidation);
	const sessionPreflight = asRecord(operationalProgress?.sessionContinuityPreflight);
	const evidence = asRecord(progress?.evidence);

	// 优先读取真实 local-deployment-execution.ts 产出的 operationalProgress 字段，再兼容扁平字段。
	const blockingResourcesRaw = operationalProgress?.blockingResources;
	const blockingResourceDescriptions: string[] = [];
	if (Array.isArray(blockingResourcesRaw)) {
		for (const item of blockingResourcesRaw) {
			const rec = asRecord(item);
			const res = readTrimmedString(rec, ["resource"]);
			const reason = readTrimmedString(rec, ["reason"]);
			const fallbackLabel = reason ?? res;
			if (res && reason) blockingResourceDescriptions.push(`${res}: ${reason}`);
			else if (fallbackLabel) blockingResourceDescriptions.push(fallbackLabel);
		}
	}

	const acceptedStages = acceptedEffects ? Object.keys(acceptedEffects) : [];
	let latestAcceptedEffectAtMs: number | null = null;
	if (acceptedEffects) {
		for (const effectVal of Object.values(acceptedEffects)) {
			const ts = readFiniteNumber(asRecord(effectVal), ["observedAtEpochMs"]);
			if (ts !== null && (latestAcceptedEffectAtMs === null || ts > latestAcceptedEffectAtMs)) {
				latestAcceptedEffectAtMs = ts;
			}
		}
	}

	const stage =
		readTrimmedString(activeAction, ["stage", "kind"]) ??
		readTrimmedString(targetStageBudget, ["stage"]) ??
		readTrimmedString(analysisRecovery, ["unfinishedStage"]) ??
		readTrimmedString(operationalProgress, ["currentStage", "stage", "activeStage"]) ??
		readTrimmedString(analysis, ["currentStage", "stage", "status"]) ??
		readTrimmedString(progress, ["stage", "currentStage", "sourceValidation"]) ??
		(acceptedStages.length > 0 ? `已确认阶段：${acceptedStages.at(-1)}` : null) ??
		(record.businessDisposition === "agent_review_ready"
			? "结果已就绪"
			: record.businessDisposition === "agent_judgment_required"
				? "等待 Agent 决策"
				: record.businessDisposition === "machine_evidence_pending"
					? "等待机器证据"
					: record.businessDisposition === "cancelled"
						? "已取消"
						: null);

	const lastProgressAtEpochMs =
		readFiniteNumber(activeAction, ["observedAtEpochMs"]) ??
		latestAcceptedEffectAtMs ??
		readFiniteNumber(operationalProgress, [
			"lastProgressAtEpochMs",
			"lastObservationAtEpochMs",
			"updatedAtEpochMs",
		]) ??
		readFiniteNumber(analysis, ["lastProgressAtEpochMs", "updatedAtEpochMs"]) ??
		readFiniteNumber(progress, ["lastProgressAtEpochMs"]);

	const waitingOn =
		readTrimmedString(activeAction, ["resource"]) ??
		readTrimmedString(analysisRecovery, ["condition"]) ??
		readTrimmedString(sessionPreflight, ["recoveryCondition"]) ??
		readTrimmedString(operationalProgress, ["waitingOn", "waitingTarget"]) ??
		readTrimmedString(recovery, ["trigger", "waitingOn"]) ??
		(record.businessDisposition === "machine_evidence_pending"
			? "机器恢复证据"
			: record.resultDelivery?.awaitingTransportReceipt
				? "会话结果投递回执"
				: null);

	const preflightBlockingReasons = Array.isArray(sessionPreflight?.blockingReasons)
		? sessionPreflight.blockingReasons.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
		: [];
	const blockingReason =
		(blockingResourceDescriptions.length > 0 ? blockingResourceDescriptions.join("；") : null) ??
		readTrimmedString(opSourceValidation, ["blockingReason"]) ??
		(preflightBlockingReasons.length > 0 ? preflightBlockingReasons.join("；") : null) ??
		readTrimmedString(operationalProgress, ["blockingReason", "currentBlocker", "blocker"]) ??
		readTrimmedString(recovery, ["reason", "blockingReason", "missingEvidence"]);

	const nextStep =
		readTrimmedString(progress, ["nextAction", "nextStep"]) ??
		readTrimmedString(operationalProgress, ["nextStep", "nextAction"]) ??
		readTrimmedString(analysisRecovery, ["condition"]) ??
		readTrimmedString(recovery, ["action"]);

	const targetDeviceLabel =
		readTrimmedString(operationalProgress, ["targetDeviceLabel", "targetHost", "runtimeHost"]) ??
		readTrimmedString(analysis, ["targetDeviceLabel", "targetHost", "runtimeHost"]) ??
		readTrimmedString(progress, ["targetDeviceLabel", "targetHost"]);

	const candidateCommit =
		readTrimmedString(analysis, ["candidateSourceCommit"]) ?? readTrimmedString(progress, ["candidateSourceCommit"]);
	const sourceValidationStatus =
		readTrimmedString(opSourceValidation, ["status"]) ?? readTrimmedString(progress, ["sourceValidation"]);
	const versionParts = [
		sourceValidationStatus ? `校验:${sourceValidationStatus}` : null,
		candidateCommit ? `候选:${candidateCommit.slice(0, 10)}` : null,
		acceptedStages.length > 0 ? `已证阶段:${acceptedStages.length}` : null,
	].filter((part): part is string => part !== null);
	const versionOrSummary =
		readTrimmedString(operationalProgress, ["versionOrSummary", "summary"]) ??
		(versionParts.length > 0 ? versionParts.join(" · ") : null);

	const evidenceLinks: RuntimeTaskProgressEvidenceLink[] = [];
	const seenTargets = new Set<string>();
	const pushLink = (
		label: string,
		target: string | null,
		kind: RuntimeTaskProgressEvidenceLink["kind"] = "file_path",
	) => {
		if (!target || seenTargets.has(target)) return;
		seenTargets.add(target);
		evidenceLinks.push({
			label: label.slice(0, 120),
			kind,
			target: target.slice(0, 500),
			readability: "unknown",
		});
	};

	pushLink("结果文件", record.specification.resultFile, "command_execution");
	pushLink("复盘请求原件", readTrimmedString(progress, ["retrospectiveAnalysisRequestFilePath"]), "file_path");
	pushLink("执行目录", readTrimmedString(analysis, ["executionDirectory"]), "file_path");
	pushLink("源码验证报告", readTrimmedString(opSourceValidation, ["reportPath"]), "file_path");
	pushLink("证据文件", readTrimmedString(evidence, ["evidenceFilePath", "path"]), "file_path");
	if (Array.isArray(operationalProgress?.verifiedCheckpointFilePaths)) {
		for (const cpPath of operationalProgress.verifiedCheckpointFilePaths) {
			if (typeof cpPath === "string" && cpPath.trim()) {
				pushLink(`检查点: ${summarizeFilePathLabel(cpPath.trim())}`, cpPath.trim(), "file_path");
			}
		}
	}
	if (acceptedEffects) {
		for (const [stageName, effectVal] of Object.entries(acceptedEffects)) {
			const refPath = readTrimmedString(asRecord(effectVal), ["evidenceReference"]);
			if (refPath) pushLink(`已证效果(${stageName})`, refPath, "file_path");
		}
	}
	for (const pathItem of record.specification.recoveryEvidencePaths ?? []) {
		pushLink(`恢复证据: ${summarizeFilePathLabel(pathItem)}`, pathItem, "file_path");
	}
	const recoveryEvidencePaths = recovery?.evidence_paths;
	if (Array.isArray(recoveryEvidencePaths)) {
		for (const item of recoveryEvidencePaths) {
			if (typeof item === "string" && item.trim()) {
				pushLink(`恢复证据: ${summarizeFilePathLabel(item)}`, item.trim(), "file_path");
			}
		}
	}

	return {
		stage,
		lastProgressAtEpochMs,
		waitingOn,
		blockingReason,
		nextStep,
		targetDeviceLabel,
		versionOrSummary,
		evidenceLinks,
	};
}

export function hasTaskCommandResult(disposition: TaskCommandExecutionRecord["businessDisposition"]): boolean {
	return disposition === "agent_review_ready" || disposition === "agent_judgment_required";
}

export function resolveProgressDeviceLabel(exec: RuntimeProjectedTaskCommandExecution) {
	if (exec.revokedAtEpochMs !== null || exec.businessDisposition === "cancelled") return null;
	if (exec.activity === "history" && exec.resultDelivery && exec.resultDelivery.state !== "native_accepted")
		return null;
	return exec.targetDeviceLabel;
}

function executionPriority(exec: RuntimeProjectedTaskCommandExecution): number {
	if (exec.blockingReason) return 0;
	if (exec.activity === "waiting_for_result") {
		if (exec.resultDelivery?.confirmationTimedOut) return 1;
		if (exec.resultDelivery?.state === "submission_unknown" && !exec.resultDelivery.awaitingTransportReceipt)
			return 2;
		return 3;
	}
	return exec.activity === "waiting_for_evidence" ? 4 : 5;
}

// 列表和详情读取顺序不同，优先展示阻塞和接收异常，同一优先级展示最近更新的记录。
export function selectPrimaryExecution(executions: readonly RuntimeProjectedTaskCommandExecution[]) {
	return executions
		.filter(isActiveExecution)
		.sort(
			(a, b) =>
				executionPriority(a) - executionPriority(b) ||
				b.updatedAtEpochMs - a.updatedAtEpochMs ||
				a.executionId.localeCompare(b.executionId),
		)[0];
}

function isActiveExecution(execution: RuntimeProjectedTaskCommandExecution) {
	const activity = execution.activity ?? resolveExecutionActivity(execution, "current");
	return activity !== "history" && activity !== "unknown";
}

function resolveExecutionActivity(
	record: Pick<
		RuntimeProjectedTaskCommandExecution,
		"businessDisposition" | "revokedAtEpochMs" | "launchState" | "resultDelivery"
	>,
	ownership: "waiting" | "current" | "other",
): NonNullable<RuntimeProjectedTaskCommandExecution["activity"]> {
	if (record.revokedAtEpochMs !== null || record.businessDisposition === "cancelled") return "history";
	if (hasTaskCommandResult(record.businessDisposition)) {
		if (ownership === "waiting") return "waiting_for_result";
		if (ownership === "other") return "history";
		return record.resultDelivery?.awaitingTransportReceipt || record.resultDelivery?.state === "known_not_submitted"
			? "active"
			: "history";
	}
	if (
		record.launchState === "running" ||
		record.launchState === "launching" ||
		record.launchState === "registered" ||
		record.businessDisposition === "machine_evidence_pending" ||
		record.resultDelivery?.awaitingTransportReceipt
	)
		return "active";
	return ownership === "waiting" ? "waiting_for_evidence" : "unknown";
}

export function projectTaskCommandExecutionProgress(
	record: TaskCommandExecutionRecord,
	ownership: "waiting" | "current" | "other" = "current",
): RuntimeProjectedTaskCommandExecution {
	const progressObj = asRecord(record.progress);
	const structuredParse = taskCommandExecutionStructuredProgressSnapshotSchema.safeParse(
		progressObj?.structuredProgressSnapshot,
	);
	const structured = structuredParse.success ? structuredParse.data : null;
	const adapted = deriveLocalDeploymentAdapterFields(record);

	const activity = resolveExecutionActivity(record, ownership);
	const confirmationTimedOut =
		record.resultDelivery?.state === "submission_unknown" &&
		!record.resultDelivery.awaitingTransportReceipt &&
		record.resultDelivery.nativeReceipt?.reason === "submit_confirmation_budget_exhausted";
	const cancelled = record.revokedAtEpochMs !== null || record.businessDisposition === "cancelled";
	const stage = cancelled ? "已取消" : (structured?.stage ?? adapted.stage);
	const lastProgressAtEpochMs = structured?.lastProgressAtEpochMs ?? adapted.lastProgressAtEpochMs;
	let waitingOn = structured?.waitingOn ?? adapted.waitingOn;
	if (activity === "history") waitingOn = null;
	else if (activity === "waiting_for_evidence") waitingOn = "等待机器证据";
	else if (activity === "waiting_for_result") {
		waitingOn = confirmationTimedOut
			? "结果通知接收确认超时"
			: record.resultDelivery?.state === "submission_unknown" && !record.resultDelivery.awaitingTransportReceipt
				? "结果通知接收未确认"
				: "等待结果接续";
	} else if (record.resultDelivery?.state === "known_not_submitted") waitingOn ??= "结果通知尚未提交";
	const blockingReason = activity === "history" ? null : (structured?.blockingReason ?? adapted.blockingReason);
	const nextStep = structured?.nextStep ?? adapted.nextStep;
	const targetDeviceLabel = structured?.targetDeviceLabel ?? adapted.targetDeviceLabel;
	const versionOrSummary = structured?.versionOrSummary ?? adapted.versionOrSummary;

	const evidenceMap = new Map<string, RuntimeTaskProgressEvidenceLink>();
	for (const link of [...(structured?.evidenceLinks ?? []), ...adapted.evidenceLinks]) {
		if (!evidenceMap.has(link.target)) evidenceMap.set(link.target, link);
	}

	const recoveryObj = asRecord(record.recovery);
	const analysisRecovery = asRecord(asRecord(progressObj?.analysis)?.recovery);
	const opTargetBudget = asRecord(asRecord(asRecord(progressObj?.analysis)?.operationalProgress)?.targetStageBudget);
	const budgetEntries = Object.values(record.recoveryEvidenceAttemptBudgets ?? {});
	const latestBudget =
		record.lastRecoveryEvidenceSha256 && record.recoveryEvidenceAttemptBudgets?.[record.lastRecoveryEvidenceSha256]
			? record.recoveryEvidenceAttemptBudgets[record.lastRecoveryEvidenceSha256]
			: budgetEntries.at(-1);
	const maxAttempts =
		latestBudget?.maximumResumeAttempts ??
		readFiniteNumber(recoveryObj, ["maximum_unchanged_retries", "maximumResumeAttempts"]);
	const attemptsUsed =
		latestBudget?.resumeAttemptsUsed ??
		readFiniteNumber(opTargetBudget, ["attemptsUsed"]) ??
		record.unchangedRecoveryAttemptCount;

	const unknownFields: string[] = [];
	if (stage === null) unknownFields.push("stage");
	if (lastProgressAtEpochMs === null) unknownFields.push("lastProgressAt");
	if (
		activity !== "history" &&
		waitingOn === null &&
		(record.launchState === "running" || record.businessDisposition === "machine_evidence_pending")
	) {
		unknownFields.push("waitingOn");
	}
	if (nextStep === null) unknownFields.push("nextStep");
	if (targetDeviceLabel === null) unknownFields.push("targetDevice");
	if (record.recoveryEvidenceObservationStatus === "unknown") unknownFields.push("recoveryObservation");

	return {
		executionId: record.executionId,
		activity,
		label: record.specification.label,
		targetDeviceLabel,
		launchState: record.launchState,
		businessDisposition: record.businessDisposition,
		stage,
		versionOrSummary,
		startedAtEpochMs: record.createdAtEpochMs,
		lastProgressAtEpochMs,
		updatedAtEpochMs: record.updatedAtEpochMs,
		waitingOn,
		blockingReason,
		nextStep,
		retry: {
			attemptsUsed: Math.max(0, Math.floor(attemptsUsed)),
			maxAttempts: maxAttempts !== null ? Math.max(0, Math.floor(maxAttempts)) : null,
			nextRetryAtEpochMs:
				record.nextRecoveryAtEpochMs ??
				readFiniteNumber(recoveryObj, ["retry_not_before_epoch_ms"]) ??
				readFiniteNumber(analysisRecovery, ["nextCheckAtEpochMs"]),
			observationStatus: record.recoveryEvidenceObservationStatus ?? "known",
			recoveryAction: readTrimmedString(recoveryObj, ["action"]),
		},
		resultDelivery: record.resultDelivery
			? {
					stage: record.resultDelivery.stage,
					state: record.resultDelivery.state,
					attemptCount: record.resultDelivery.attemptCount,
					awaitingTransportReceipt: record.resultDelivery.awaitingTransportReceipt,
					...(confirmationTimedOut ? { confirmationTimedOut: true } : {}),
				}
			: null,
		revokedAtEpochMs: record.revokedAtEpochMs,
		unprovenSupervisorRecovery: record.unprovenSupervisorRecoveryObservation
			? {
					missingEvidence: record.unprovenSupervisorRecoveryObservation.missingEvidence,
					recoveryAction: record.unprovenSupervisorRecoveryObservation.recoveryAction,
					attemptsUsed: record.unprovenSupervisorRecoveryObservation.unprovenSingleFlightResumeAttemptCount,
					maxAttempts: record.unprovenSupervisorRecoveryObservation.maximumUnprovenSingleFlightResumeAttempts,
				}
			: null,
		evidenceLinks: [...evidenceMap.values()],
		unknownFields,
	};
}

export function partitionAgentWorkProgressEntriesByTurn(summary: RuntimeTaskSessionSummary | null | undefined) {
	const entries = resolveAgentWorkProgressEntriesForDisplay(summary);
	const legacyGoal = resolveAgentCurrentWorkPhaseGoalForDisplay(summary);
	const currentTurnStartedAtEpochMs =
		summary?.agentResponseGenerationTurnStarted?.startedAt ?? summary?.agentCurrentWorkPhaseGoalInvalidatedAt ?? null;
	const currentTurnEntries: typeof entries = [];
	const earlierEntries: typeof entries = [];
	for (const entry of entries) {
		// 使用 recordedAt（而非 updatedAt）判断条目归属回合：上一轮建立、在本轮被自动收口为 outcome_unknown 的记录仍归入早先轮次。
		if (
			!entry.isHistorical &&
			(currentTurnStartedAtEpochMs === null || entry.recordedAt >= currentTurnStartedAtEpochMs)
		) {
			currentTurnEntries.push(entry);
		} else {
			earlierEntries.push(entry);
		}
	}
	return {
		currentTurnStartedAtEpochMs,
		currentTurnEntries,
		earlierEntries,
		legacyFallbackGoal: legacyGoal
			? {
					goalText: legacyGoal.goalText,
					source: legacyGoal.source,
					updatedAt: legacyGoal.updatedAt,
					isHistorical: legacyGoal.isHistorical,
				}
			: null,
	};
}

export function preservePersistedAgentNativePlanSnapshotAgainstStaleSnapshot(
	persisted: RuntimeAgentNativePlanSnapshot | null | undefined,
	incoming: RuntimeAgentNativePlanSnapshot | null | undefined,
): RuntimeAgentNativePlanSnapshot | null | undefined {
	// 严格区分：incoming === null 表示显式清空（如换原生会话、交接），绝不能复活旧盘快照；仅 incoming === undefined（旧快照缺字段）才保留 persisted。
	if (incoming === null) return null;
	if (!persisted) return incoming;
	if (incoming === undefined) return persisted;
	if (
		persisted.owningKanbanTaskConversationSessionId === incoming.owningKanbanTaskConversationSessionId &&
		persisted.owningNativeConversationSessionId === incoming.owningNativeConversationSessionId &&
		persisted.observedAt > incoming.observedAt
	) {
		return persisted;
	}
	return incoming;
}

export function resolveNativePlanSnapshotForDisplay(
	summary: RuntimeTaskSessionSummary | null | undefined,
	options?: {
		overrideSnapshot?: RuntimeAgentNativePlanSnapshot | null;
		codexRolloutUnavailableReason?: string | null;
	},
): RuntimeTaskNativePlanProjectionView {
	const agentId = summary?.agentId ?? null;
	const sessionTransport = summary?.sessionTransport ?? null;
	const nativeSessionId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
	const invalidatedAt = summary?.agentCurrentWorkPhaseGoalInvalidatedAt ?? -1;

	const currentAgentSupportsNativePlan =
		usesStructuredConversationService(sessionTransport) || agentId === "claude" || agentId === "codex";

	const snapshot =
		options && "overrideSnapshot" in options
			? (options.overrideSnapshot ?? null)
			: (summary?.agentNativePlanSnapshot ?? null);

	// 交接给不支持原生计划协议的 Agent 时，先判当前协议不支持，不让旧原生会话的残留快照冒充当前支持。
	if (!currentAgentSupportsNativePlan) {
		return {
			protocolSupport: "protocol_unsupported",
			protocolLabel: agentId ? `${agentId}（无结构化计划协议）` : "未知 Agent",
			unsupportedReason: agentId
				? `当前 Agent（${agentId}）未接入结构化原生计划协议，仅展示 Task Progress 与实测证据。`
				: "当前任务尚未绑定活跃 Agent 会话，无法读取原生计划。",
			isHistorical: Boolean(snapshot),
			staleReason: snapshot ? "交接前会话的历史原生计划已归档，当前 Agent 不支持该协议。" : null,
			observedAtEpochMs: null,
			entries: [],
		};
	}

	const structuredPlanLabel =
		sessionTransport === "claude_agent_sdk_subprocess"
			? "Claude Code 原生计划"
			: sessionTransport === "codex_app_server_subprocess"
				? "Codex 原生计划"
				: "ACP 原生计划";
	const protocolLabel =
		snapshot?.source === "acp_structured_plan"
			? structuredPlanLabel
			: snapshot?.source === "claude_native_task_list"
				? "Claude 任务列表"
				: snapshot?.source === "claude_todo_write_tool"
					? "Claude TodoWrite"
					: snapshot?.source === "codex_rollout_update_plan"
						? "Codex update_plan"
						: usesStructuredConversationService(sessionTransport)
							? structuredPlanLabel
							: agentId === "claude"
								? "Claude 任务/Todo"
								: "Codex 计划协议";

	if (snapshot) {
		const sessionMismatch =
			snapshot.owningKanbanTaskConversationSessionId !== summary?.taskId ||
			(snapshot.owningNativeConversationSessionId !== null &&
				nativeSessionId !== null &&
				snapshot.owningNativeConversationSessionId !== nativeSessionId);
		const incarnationMismatch = Boolean(
			snapshot.owningRuntimeSessionIncarnationId &&
				summary?.runtimeSessionIncarnationId &&
				snapshot.owningRuntimeSessionIncarnationId !== summary.runtimeSessionIncarnationId,
		);
		// Codex rollout 从磁盘读出时无 incarnationId：若计划观察时间早于当前活进程启动时间，视为重启前历史计划。
		const predatesCurrentProcess = Boolean(
			snapshot.source === "codex_rollout_update_plan" &&
				summary?.startedAt != null &&
				snapshot.observedAt < summary.startedAt,
		);
		const invalidatedByNewPrompt = snapshot.observedAt <= invalidatedAt;
		const isHistorical = sessionMismatch || incarnationMismatch || predatesCurrentProcess || invalidatedByNewPrompt;
		const staleReason = sessionMismatch
			? "原生会话已切换（交接或重启前的历史计划）"
			: incarnationMismatch || predatesCurrentProcess
				? "运行时会话代际已变化（重启前历史计划）"
				: invalidatedByNewPrompt
					? "新用户输入前的历史计划（已失效）"
					: null;
		return {
			protocolSupport: snapshot.entries.length > 0 ? "supported_active" : "supported_empty",
			protocolLabel,
			unsupportedReason: snapshot.entries.length === 0 ? "最新一次原生计划更新已清空所有条目。" : null,
			isHistorical,
			staleReason,
			observedAtEpochMs: snapshot.observedAt,
			entries: snapshot.entries,
		};
	}

	return {
		protocolSupport: "supported_empty",
		protocolLabel,
		unsupportedReason:
			options?.codexRolloutUnavailableReason ??
			(agentId === "codex" && !usesStructuredConversationService(sessionTransport)
				? "当前 Codex 会话在已读取窗口内未见 update_plan 记录（PTY 通道仅在调用该工具并落盘 rollout 时可见）。"
				: null),
		isHistorical: false,
		staleReason: null,
		observedAtEpochMs: null,
		entries: [],
	};
}

export function mutateTaskDeliveryObjectivePhases(
	existingPhases: readonly RuntimeTaskDeliveryObjectivePhase[] | undefined,
	mutations: readonly RuntimeTaskDeliveryObjectiveMutation[],
	writerRole: "worker" | "orchestrator" | "user",
	nowEpochMs: number,
): RuntimeTaskDeliveryObjectivePhase[] {
	const phases: RuntimeTaskDeliveryObjectivePhase[] = (existingPhases ?? []).map((phase) => ({
		...phase,
		objectives: phase.objectives.map((objective) => ({ ...objective })),
	}));

	const countTotalObjectives = () => phases.reduce((sum, phase) => sum + phase.objectives.length, 0);

	const findOrCreatePhase = (phaseId: string, title?: string): RuntimeTaskDeliveryObjectivePhase => {
		const existing = phases.find((phase) => phase.phaseId === phaseId);
		if (existing) return existing;
		if (phases.length >= MAX_TASK_DELIVERY_OBJECTIVE_PHASES) {
			throw new Error(`任务交付阶段数量已达上限（${MAX_TASK_DELIVERY_OBJECTIVE_PHASES}），建议拆分新任务继续推进。`);
		}
		const created: RuntimeTaskDeliveryObjectivePhase = {
			phaseId,
			title: title?.trim() || (phaseId === DEFAULT_PHASE_ID ? DEFAULT_PHASE_TITLE : phaseId),
			status: "active",
			objectives: [],
			createdAt: nowEpochMs,
			updatedAt: nowEpochMs,
			archivedAt: null,
		};
		phases.push(created);
		return created;
	};

	for (const mutation of mutations) {
		switch (mutation.action) {
			case "upsert_phase": {
				const existing = phases.find((phase) => phase.phaseId === mutation.phaseId);
				if (existing) {
					existing.title = mutation.title;
					if (mutation.summary !== undefined) existing.summary = mutation.summary;
					existing.updatedAt = nowEpochMs;
				} else {
					const created = findOrCreatePhase(mutation.phaseId, mutation.title);
					if (mutation.summary !== undefined) created.summary = mutation.summary;
				}
				break;
			}
			case "archive_phase": {
				const target = phases.find((phase) => phase.phaseId === mutation.phaseId);
				if (!target) throw new Error(`未找到要归档的阶段：${mutation.phaseId}`);
				target.status = "archived";
				if (mutation.summary !== undefined) target.summary = mutation.summary;
				target.archivedAt = nowEpochMs;
				target.updatedAt = nowEpochMs;
				break;
			}
			case "reopen_phase": {
				const target = phases.find((phase) => phase.phaseId === mutation.phaseId);
				if (!target) throw new Error(`未找到要重开的阶段：${mutation.phaseId}`);
				target.status = "active";
				target.archivedAt = null;
				target.updatedAt = nowEpochMs;
				break;
			}
			case "upsert_objective": {
				const phaseId = mutation.phaseId?.trim() || DEFAULT_PHASE_ID;
				const phase = findOrCreatePhase(phaseId, mutation.phaseTitle);
				if (phase.status === "archived") {
					throw new Error(`阶段「${phase.title}」已归档，请先重开阶段或写入新的活跃阶段。`);
				}
				const existing = phase.objectives.find((item) => item.objectiveId === mutation.objectiveId);
				if (existing) {
					existing.title = mutation.title;
					existing.status = mutation.status;
					if (mutation.statusExplanation !== undefined) existing.statusExplanation = mutation.statusExplanation;
					if (mutation.targetDeviceLabel !== undefined) {
						existing.targetDeviceLabel = mutation.targetDeviceLabel ?? undefined;
					}
					if (mutation.evidenceRefs !== undefined) existing.evidenceRefs = mutation.evidenceRefs;
					existing.writerRole = writerRole;
					existing.updatedAt = nowEpochMs;
				} else {
					if (phase.objectives.length >= MAX_TASK_DELIVERY_OBJECTIVES_PER_PHASE) {
						throw new Error(
							`阶段「${phase.title}」目标数量已达上限（${MAX_TASK_DELIVERY_OBJECTIVES_PER_PHASE}），请归档已完成阶段后新建阶段。`,
						);
					}
					if (countTotalObjectives() >= MAX_TASK_DELIVERY_OBJECTIVES_TOTAL) {
						throw new Error(
							`任务交付目标总数量已达安全上限（${MAX_TASK_DELIVERY_OBJECTIVES_TOTAL}），建议拆分新任务。`,
						);
					}
					phase.objectives.push({
						objectiveId: mutation.objectiveId,
						title: mutation.title,
						status: mutation.status,
						...(mutation.statusExplanation !== undefined
							? { statusExplanation: mutation.statusExplanation }
							: {}),
						...(mutation.targetDeviceLabel ? { targetDeviceLabel: mutation.targetDeviceLabel } : {}),
						...(mutation.evidenceRefs !== undefined ? { evidenceRefs: mutation.evidenceRefs } : {}),
						writerRole,
						createdAt: nowEpochMs,
						updatedAt: nowEpochMs,
					});
				}
				phase.updatedAt = nowEpochMs;
				break;
			}
			case "remove_objective": {
				const phase = phases.find((item) => item.phaseId === mutation.phaseId);
				if (!phase) break;
				const next = phase.objectives.filter((item) => item.objectiveId !== mutation.objectiveId);
				if (next.length !== phase.objectives.length) {
					phase.objectives = next;
					phase.updatedAt = nowEpochMs;
				}
				break;
			}
		}
	}

	return phases;
}

export function buildTaskLongRunningProgressDigest(input: {
	deliveryObjectivePhases?: readonly RuntimeTaskDeliveryObjectivePhase[] | null;
	backgroundExecutions?: readonly RuntimeProjectedTaskCommandExecution[] | null;
	parallelDeviceCount?: number;
	blockingHeadline?: string | null;
	blockingSeverity?: RuntimeTaskProgressBlockingSeverity;
	lastProgressAtEpochMs?: number | null;
	hasUnknownData?: boolean;
}): RuntimeTaskLongRunningProgressDigest {
	const phases = input.deliveryObjectivePhases ?? [];
	let activeObjTotal = 0;
	let activeObjAchieved = 0;
	let activeObjOpen = 0;
	let activeObjBlocked = 0;
	let archivedPhases = 0;
	let hasUnknown = Boolean(input.hasUnknownData);

	for (const phase of phases) {
		if (phase.status === "archived") {
			archivedPhases += 1;
			continue;
		}
		for (const objective of phase.objectives) {
			activeObjTotal += 1;
			if (objective.status === "achieved") activeObjAchieved += 1;
			else if (objective.status === "open") activeObjOpen += 1;
			else if (objective.status === "blocked") activeObjBlocked += 1;
			else if (objective.status === "unknown") hasUnknown = true;
		}
	}

	const executions = input.backgroundExecutions ?? [];
	const activeExecutions = executions.filter(isActiveExecution);
	for (const execution of activeExecutions) {
		if (
			execution.activity === "waiting_for_evidence" ||
			execution.unknownFields.length > 0 ||
			execution.launchState === "unknown"
		) {
			hasUnknown = true;
		}
	}

	let severity: RuntimeTaskProgressBlockingSeverity = input.blockingSeverity ?? "none";
	let headline = input.blockingHeadline?.trim() || null;

	if ((severity === "none" || severity === "waiting") && activeObjBlocked > 0) {
		severity = "blocked";
		if (!headline || input.blockingSeverity === "waiting") {
			const firstBlocked = phases
				.filter((phase) => phase.status === "active")
				.flatMap((phase) => phase.objectives)
				.find((objective) => objective.status === "blocked");
			headline = firstBlocked ? `阻塞：${firstBlocked.title}` : `有 ${activeObjBlocked} 项阻塞目标`;
		}
	}
	if ((severity === "none" || severity === "waiting") && activeExecutions.length > 0) {
		const primary = selectPrimaryExecution(activeExecutions);
		if (primary?.blockingReason) {
			severity = "blocked";
			headline = `阻塞：${primary.blockingReason}`;
		} else if (primary) {
			severity = "waiting";
			headline ??= primary.waitingOn ?? primary.stage ?? primary.label;
		}
	}

	let lastProgressAt = input.lastProgressAtEpochMs ?? null;
	for (const execution of executions) {
		if (
			execution.lastProgressAtEpochMs !== null &&
			(lastProgressAt === null || execution.lastProgressAtEpochMs > lastProgressAt)
		) {
			lastProgressAt = execution.lastProgressAtEpochMs;
		}
	}

	const baseDigest: RuntimeTaskLongRunningProgressDigest = {
		t: activeObjTotal,
		a: activeObjAchieved,
		o: activeObjOpen,
		b: activeObjBlocked,
		ar: archivedPhases,
		bg: activeExecutions.length,
		dv: Math.max(0, input.parallelDeviceCount ?? 0),
		s: severity,
		h: null,
		lp: lastProgressAt,
		u: hasUnknown,
	};

	if (headline) {
		const encoder = new TextEncoder();
		const baseBytes = encoder.encode(JSON.stringify(baseDigest)).length;
		// `"h":null` (4 chars) → `"h":"..."` (+2 quotes minus 4 = -2 bytes); 留 6 字节转义余量，确保总序列化严格 <= 200 UTF-8 字节。
		const headlineByteBudget = Math.max(0, MAX_TASK_LONG_RUNNING_PROGRESS_DIGEST_UTF8_BYTES - baseBytes - 6);
		const clipped = truncateStringToUtf8Bytes(headline, headlineByteBudget).slice(0, 48);
		if (clipped.length > 0) {
			baseDigest.h = clipped;
		}
		while (
			baseDigest.h &&
			encoder.encode(JSON.stringify(baseDigest)).length > MAX_TASK_LONG_RUNNING_PROGRESS_DIGEST_UTF8_BYTES
		) {
			baseDigest.h = baseDigest.h.slice(0, -1) || null;
		}
	}

	return baseDigest;
}

export function hasMeaningfulTaskLongRunningProgressDigest(
	digest: RuntimeTaskLongRunningProgressDigest | null | undefined,
): boolean {
	if (!digest) return false;
	return digest.t > 0 || digest.ar > 0 || digest.bg > 0 || digest.dv > 1 || digest.s !== "none" || Boolean(digest.h);
}
