export type JsonRecord = Record<string, unknown>;

const COMPACT_TASK_OMIT_EMPTY_ARRAY_KEYS: ReadonlySet<string> = new Set([
	"taskCommentEntries",
	"agentWorkProgressEntries",
]);

const COMPACT_TASK_OMIT_KEYS: ReadonlySet<string> = new Set(["backlogTaskCreationRepositoryBaseline"]);

const COMPACT_TASK_SESSION_OMIT_KEYS: ReadonlySet<string> = new Set([
	"codexNativeSessionControlEndpoint",
	"runtimeSessionIncarnationId",
]);

// facet 三元组（turnOwner / liveness / userTurnKind）必须成组存在，否则 resolveSessionFacets 会回退到 legacy state 推导。
const COMPACT_TASK_SESSION_PRESERVE_NULL_KEYS: ReadonlySet<string> = new Set(["turnOwner", "userTurnKind"]);

const COMPACT_TASK_CREATION_ORIGIN_OMIT_KEYS: ReadonlySet<string> = new Set([
	"resolvedStartupSettings",
	"subjectKanbanBoardCard",
	"creationLedgerEventId",
]);

const COMPACT_DEPLOYMENT_PLACEHOLDER_METRIC_KEYS: ReadonlySet<string> = new Set(["httpDowntimeMs", "nativeModelUsage"]);

const COMPACT_DEPLOYMENT_OMIT_EMPTY_ARRAY_KEYS: ReadonlySet<string> = new Set([
	"deepAnalysisReasons",
	"observedStageFailures",
	"blockingReasons",
	"blockingSessions",
	"pendingEntries",
]);

function isPlainObject(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function omitNullishFields<T>(
	value: T,
	options?: {
		omitEmptyArrayKeys?: ReadonlySet<string>;
		preserveNullKeys?: ReadonlySet<string>;
	},
): T {
	if (Array.isArray(value)) {
		return value.map((item) => omitNullishFields(item, options)) as T;
	}
	if (!isPlainObject(value)) {
		return value;
	}
	const result: JsonRecord = {};
	for (const [key, entryValue] of Object.entries(value)) {
		if (entryValue === undefined) continue;
		if (entryValue === null) {
			if (options?.preserveNullKeys?.has(key)) {
				result[key] = null;
			}
			continue;
		}
		if (Array.isArray(entryValue) && entryValue.length === 0 && options?.omitEmptyArrayKeys?.has(key)) {
			continue;
		}
		result[key] = omitNullishFields(entryValue, options);
	}
	return result as T;
}

function projectCompactProgressEntry(entry: unknown): unknown {
	if (!isPlainObject(entry)) return entry;
	const projected: JsonRecord = {};
	for (const key of [
		"progressEntryId",
		"progressText",
		"outcome",
		"outcomeExplanation",
		"recordedAt",
		"updatedAt",
	] as const) {
		const value = entry[key];
		if (value !== undefined && value !== null) {
			projected[key] = value;
		}
	}
	return projected;
}

function projectCompactWorkPhaseGoal(goal: unknown): unknown {
	if (goal === null || goal === undefined) return null;
	if (!isPlainObject(goal)) return goal;
	const projected: JsonRecord = {};
	for (const key of ["goalText", "source", "updatedAt"] as const) {
		const value = goal[key];
		if (value !== undefined && value !== null) {
			projected[key] = value;
		}
	}
	return projected;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function projectCompactProgressMutationOutput(
	result: JsonRecord,
	options?: {
		verbose?: boolean;
		taskId?: string;
		conversationSessionId?: string;
	},
): JsonRecord {
	if (options?.verbose) return result;
	const summary = isPlainObject(result.summary) ? result.summary : null;
	const sessionMetadata =
		summary && isPlainObject(summary.taskConversationSessionMetadata)
			? summary.taskConversationSessionMetadata
			: null;
	const entries = Array.isArray(summary?.agentWorkProgressEntries) ? summary.agentWorkProgressEntries : [];
	const latestEntry = entries.length > 0 ? projectCompactProgressEntry(entries[entries.length - 1]) : null;
	// 在 RuntimeTaskSessionSummary 中，summary.taskId 存的是会话键（conversationSessionId）；
	// 侧会话（task_collaborator / by_the_way）的宿主卡片 ID 在 taskConversationSessionMetadata.workspaceTaskId 或调用方 options.taskId。
	const summarySessionId = nonEmptyString(summary?.taskId);
	const taskId =
		nonEmptyString(sessionMetadata?.workspaceTaskId) ?? nonEmptyString(options?.taskId) ?? summarySessionId;
	const conversationSessionId = summarySessionId ?? nonEmptyString(options?.conversationSessionId) ?? taskId;
	const output: JsonRecord = {
		ok: result.ok ?? true,
		...(typeof result.error === "string" ? { error: result.error } : {}),
		...(taskId ? { taskId } : {}),
		...(conversationSessionId ? { conversationSessionId } : {}),
		...(summary
			? {
					agentCurrentWorkPhaseGoal: projectCompactWorkPhaseGoal(summary.agentCurrentWorkPhaseGoal),
					...(latestEntry ? { latestProgressEntry: latestEntry } : {}),
					totalProgressEntries: entries.length,
				}
			: { summary: null }),
	};
	if (typeof result.progressEntryId === "string") {
		output.progressEntryId = result.progressEntryId;
		output.replayed = result.replayed;
		if (result.replayed && result.progressEntryId !== result.currentProgressEntryId)
			output.replayNotice =
				"本次复用了历史条目，没有新增。若确需同文另记，请核对当前进展后传新的 --progress-entry-id。";
		output.currentProgressEntryId = result.currentProgressEntryId;
		if (typeof result.currentProgressEntryId === "string")
			output.nextProgressArguments = {
				"--previous-entry-id": result.currentProgressEntryId,
				"--previous-outcome": ["completed", "abandoned"],
			};
	}
	if (typeof result.taskMetadataReviewReminder === "string" && result.taskMetadataReviewReminder.length > 0) {
		output.taskMetadataReviewReminder = result.taskMetadataReviewReminder;
	}
	return output;
}

function projectCompactTaskRecord(task: JsonRecord, options?: { summary?: boolean }): JsonRecord {
	const cleaned: JsonRecord = {};
	let projectedSession: JsonRecord | undefined;
	let preservedWorkspaceGitStatus: unknown;
	let hasPreservedEstimatedCost = false;
	let preservedEstimatedCost: unknown;
	for (const [key, value] of Object.entries(task)) {
		if (COMPACT_TASK_OMIT_KEYS.has(key)) continue;
		if (options?.summary && key === "prompt") continue;
		if (key === "workspaceGitStatus") {
			// workspaceGitStatus 内部的 null 字段（如 commitsAheadOfBaseRef: null）承载「证据不足/未知」契约，非 null 对象须原样保留。
			if (value !== null && value !== undefined) {
				preservedWorkspaceGitStatus = value;
			}
			continue;
		}
		if (key === "estimatedCost") {
			// 仅当调用方显式 --include-estimated-cost 才存在；保留内部 null（不可估算/无请求时刻）与零值语义。
			hasPreservedEstimatedCost = true;
			preservedEstimatedCost = value;
			continue;
		}
		if (key === "taskDeliveryObjectivePhases" && Array.isArray(value)) {
			// 默认紧凑查询只返回活跃阶段摘要，不把已归档 Phase 或冗长明细灌入 Agent 上下文。
			let activePhaseCount = 0;
			let archivedPhaseCount = 0;
			let activeTotal = 0;
			let activeAchieved = 0;
			let activeOpen = 0;
			let activeBlocked = 0;
			let activeUnknown = 0;
			const activeOpenTitles: string[] = [];
			for (const rawPhase of value) {
				if (!isPlainObject(rawPhase)) continue;
				if (rawPhase.status === "archived") {
					archivedPhaseCount += 1;
					continue;
				}
				activePhaseCount += 1;
				const objectives = Array.isArray(rawPhase.objectives) ? rawPhase.objectives : [];
				for (const rawObj of objectives) {
					if (!isPlainObject(rawObj)) continue;
					activeTotal += 1;
					if (rawObj.status === "achieved") activeAchieved += 1;
					else if (rawObj.status === "open") {
						activeOpen += 1;
						if (!options?.summary && typeof rawObj.title === "string" && activeOpenTitles.length < 6) {
							activeOpenTitles.push(rawObj.title);
						}
					} else if (rawObj.status === "blocked") {
						activeBlocked += 1;
						if (!options?.summary && typeof rawObj.title === "string" && activeOpenTitles.length < 6) {
							activeOpenTitles.push(`[阻塞] ${rawObj.title}`);
						}
					} else if (rawObj.status === "unknown") {
						activeUnknown += 1;
						if (!options?.summary && typeof rawObj.title === "string" && activeOpenTitles.length < 6) {
							activeOpenTitles.push(`[未知] ${rawObj.title}`);
						}
					}
				}
			}
			if (activePhaseCount > 0 || archivedPhaseCount > 0) {
				cleaned.activeDeliveryObjectiveSummary = {
					activePhaseCount,
					archivedPhaseCount,
					activeTotal,
					activeAchieved,
					activeOpen,
					activeBlocked,
					...(activeUnknown > 0 ? { activeUnknown } : {}),
					...(activeOpenTitles.length > 0 ? { remainingTitles: activeOpenTitles } : {}),
				};
			}
			continue;
		}
		if (key === "session" && isPlainObject(value)) {
			const cleanedSession: JsonRecord = {};
			let preservedProgressEntries: unknown[] | undefined;
			for (const [sessionKey, sessionValue] of Object.entries(value)) {
				if (COMPACT_TASK_SESSION_OMIT_KEYS.has(sessionKey)) continue;
				if (sessionKey === "agentNativePlanSnapshot") continue;
				if (sessionKey === "agentWorkProgressEntries") {
					if (!options?.summary && Array.isArray(sessionValue) && sessionValue.length > 0) {
						preservedProgressEntries = sessionValue;
					}
					continue;
				}
				cleanedSession[sessionKey] = sessionValue;
			}
			const compactSession = omitNullishFields(cleanedSession, {
				omitEmptyArrayKeys: COMPACT_TASK_OMIT_EMPTY_ARRAY_KEYS,
				preserveNullKeys: COMPACT_TASK_SESSION_PRESERVE_NULL_KEYS,
			});
			if (preservedProgressEntries) {
				compactSession.agentWorkProgressEntries = preservedProgressEntries;
			}
			projectedSession = compactSession;
			continue;
		}
		cleaned[key] = value;
	}
	const projectedTask = omitNullishFields(cleaned, {
		omitEmptyArrayKeys: COMPACT_TASK_OMIT_EMPTY_ARRAY_KEYS,
	});
	if (task.deployment !== undefined) projectedTask.deployment = task.deployment;
	if (preservedWorkspaceGitStatus !== undefined) {
		projectedTask.workspaceGitStatus = preservedWorkspaceGitStatus;
	}
	if (hasPreservedEstimatedCost) {
		projectedTask.estimatedCost = preservedEstimatedCost;
	}
	if (projectedSession) {
		projectedTask.session = projectedSession;
	}
	return projectedTask;
}

function projectCompactTaskCreationOrigin(origin: JsonRecord): JsonRecord {
	const cleaned: JsonRecord = {};
	for (const [key, value] of Object.entries(origin)) {
		if (COMPACT_TASK_CREATION_ORIGIN_OMIT_KEYS.has(key)) continue;
		cleaned[key] = value;
	}
	return omitNullishFields(cleaned);
}

export function projectCompactTaskGetOutput(
	payload: JsonRecord,
	options?: {
		verbose?: boolean;
		includePromptStructure?: boolean;
	},
): JsonRecord {
	if (options?.verbose) return payload;
	const hasExplicitSourceRequest = Object.hasOwn(payload, "sourceRequest");
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key === "initialPromptStructure") {
			if (options?.includePromptStructure) {
				projected.initialPromptStructure = value;
			}
			continue;
		}
		if (key === "taskWorkspace") {
			// 跨实例离线回落或 getTaskContext 失败时显式返回 taskWorkspace: null，须保留 null 语义。
			projected.taskWorkspace = isPlainObject(value) ? omitNullishFields(value) : value;
			continue;
		}
		if (key === "task" && isPlainObject(value)) {
			projected.task = projectCompactTaskRecord(value);
			continue;
		}
		if (key === "taskCreationOrigin" && isPlainObject(value)) {
			projected.taskCreationOrigin = projectCompactTaskCreationOrigin(value);
			continue;
		}
		if (key === "sourceRequest" && hasExplicitSourceRequest) {
			projected.sourceRequest = value;
			continue;
		}
		if (key === "estimatedCost") {
			// 仅当显式 --include-estimated-cost 时存在，原样保留 null 语义字段。
			projected.estimatedCost = value;
			continue;
		}
		if (key === "estimatedCostUnavailableReason") {
			projected.estimatedCostUnavailableReason = value;
			continue;
		}
		if (key === "permanentlyRemovedTaskIdentityTombstones") {
			projected.permanentlyRemovedTaskIdentityTombstones = value;
			continue;
		}
		if (value === null || value === undefined) continue;
		projected[key] = omitNullishFields(value);
	}
	return projected;
}

export function projectCompactTaskListOutput(
	payload: JsonRecord,
	options?: {
		verbose?: boolean;
		summary?: boolean;
	},
): JsonRecord {
	if (options?.verbose) return payload;
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key === "tasks" && Array.isArray(value)) {
			projected.tasks = value.map((item) =>
				isPlainObject(item) ? projectCompactTaskRecord(item, { summary: options?.summary }) : item,
			);
			continue;
		}
		if (key === "column") {
			projected.column = value;
			continue;
		}
		if (key === "estimatedCostMetadata") {
			projected.estimatedCostMetadata = value;
			continue;
		}
		if (value === null || value === undefined) continue;
		projected[key] = omitNullishFields(value);
	}
	return projected;
}

export function projectCompactTaskCreateOutput(
	payload: JsonRecord,
	options?: {
		verbose?: boolean;
		isPreview?: boolean;
	},
): JsonRecord {
	if (options?.verbose || options?.isPreview) return payload;
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key === "baseRefProvenance") continue;
		if (key === "task" && isPlainObject(value)) {
			projected.task = omitNullishFields(value, {
				omitEmptyArrayKeys: COMPACT_TASK_OMIT_EMPTY_ARRAY_KEYS,
			});
			continue;
		}
		if (value === null || value === undefined) continue;
		projected[key] = value;
	}
	return projected;
}

export function projectCompactWorkUnitAssertionJson(
	payload: JsonRecord,
	options?: {
		verbose?: boolean;
	},
): JsonRecord {
	if (options?.verbose) return payload;
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key === "confirmationRoutingDecision") continue;
		if (value === null || value === undefined) continue;
		projected[key] = omitNullishFields(value);
	}
	return projected;
}

function projectCompactDeploymentExecution(execution: JsonRecord): JsonRecord {
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(execution)) {
		if (key === "operationalProgress" && isPlainObject(value)) {
			const progress: JsonRecord = {};
			for (const [progressKey, progressValue] of Object.entries(value)) {
				if (progressKey === "verifiedCheckpointFilePaths") {
					if (Array.isArray(progressValue) && progressValue.length > 0) {
						progress.verifiedCheckpointCount = progressValue.length;
					}
					continue;
				}
				progress[progressKey] = progressValue;
			}
			projected.operationalProgress = omitNullishFields(progress, {
				omitEmptyArrayKeys: COMPACT_DEPLOYMENT_OMIT_EMPTY_ARRAY_KEYS,
			});
			continue;
		}
		if (key === "metrics" && isPlainObject(value)) {
			const metrics: JsonRecord = {};
			for (const [metricKey, metricValue] of Object.entries(value)) {
				if (COMPACT_DEPLOYMENT_PLACEHOLDER_METRIC_KEYS.has(metricKey) && metricValue === null) continue;
				if (metricKey === "unknownMetricReasons" && isPlainObject(metricValue)) {
					const remainingReasons: JsonRecord = {};
					for (const [reasonKey, reasonValue] of Object.entries(metricValue)) {
						if (COMPACT_DEPLOYMENT_PLACEHOLDER_METRIC_KEYS.has(reasonKey)) continue;
						remainingReasons[reasonKey] = reasonValue;
					}
					if (Object.keys(remainingReasons).length > 0) {
						metrics.unknownMetricReasons = remainingReasons;
					}
					continue;
				}
				if (metricValue !== null && metricValue !== undefined) {
					metrics[metricKey] = metricValue;
				}
			}
			projected.metrics = metrics;
			continue;
		}
		if (Array.isArray(value) && value.length === 0 && COMPACT_DEPLOYMENT_OMIT_EMPTY_ARRAY_KEYS.has(key)) {
			continue;
		}
		if (value === null || value === undefined) continue;
		projected[key] = omitNullishFields(value, {
			omitEmptyArrayKeys: COMPACT_DEPLOYMENT_OMIT_EMPTY_ARRAY_KEYS,
		});
	}
	return projected;
}

export function projectCompactDeploymentAnalyzeOutput(
	payload: JsonRecord,
	options?: {
		verbose?: boolean;
	},
): JsonRecord {
	if (options?.verbose) return payload;
	const projected: JsonRecord = {};
	for (const [key, value] of Object.entries(payload)) {
		if (key === "executions" && Array.isArray(value)) {
			projected.executions = value.map((item) =>
				isPlainObject(item) ? projectCompactDeploymentExecution(item) : item,
			);
			continue;
		}
		if (
			(key === "unavailableExecutions" || key === "repeatedStageFailures") &&
			Array.isArray(value) &&
			value.length === 0
		) {
			continue;
		}
		if (value === null || value === undefined) continue;
		projected[key] = omitNullishFields(value);
	}
	return projected;
}
