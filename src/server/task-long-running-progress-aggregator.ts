import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import type {
	QueuedTaskPromptDeliveryEntry,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeExploratoryFindingEntry,
	RuntimeProjectedTaskCommandExecution,
	RuntimeTaskLongRunningProgressSnapshotResponse,
	RuntimeTaskParallelDeviceProgressEntry,
	RuntimeTaskProgressBlockingSeverity,
	RuntimeTaskProgressEvidenceLink,
	RuntimeTaskSessionSummary,
	RuntimeTaskVerifiedEvidenceSnapshot,
	TaskCommandExecutionRecord,
	TaskVisualizationArtifact,
} from "../core/api-contract";
import { resolveCommandDeliveryOwnership } from "../core/cross-project-task-switcher-entry-projection";
import { extractTaskSessionFactsForCrossProjectTaskViews } from "../core/in-progress-task-detail-projection";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { resolveQueuedTaskPromptAgentTurnFailureDeliveryHold } from "../core/queued-task-prompt-delivery-dispatch-eligibility";
import { resolveSessionFacets } from "../core/session-activity";
import {
	buildTaskLongRunningProgressDigest,
	partitionAgentWorkProgressEntriesByTurn,
	projectTaskCommandExecutionProgress,
	resolveNativePlanSnapshotForDisplay,
	resolveProgressDeviceLabel,
	selectPrimaryExecution,
} from "../core/task-long-running-progress-projection";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	findActiveDeploymentGroupOfWorkspace,
	readPostDeployVerificationStateSnapshot,
} from "../deployment/post-deploy-verification-state";
import { readAgentRaisedPendingUserDecisions } from "../state/agent-raised-pending-user-decision-store";
import { readExploratoryFindingEntries } from "../state/exploratory-findings-store";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";
import { readTaskCommandExecutionsForObservation } from "../task-command-execution/task-command-execution-store";
import { TaskVisualizationArtifactStore } from "../task-visualization-artifacts/task-visualization-artifact-store";
import { readCodexRolloutLatestNativePlanResult } from "../terminal/codex-native-plan-rollout-snapshot-reader";
import type { createWorkUnitRelationReadApi } from "../trpc/work-unit-relation-read-api";

export interface BuildTaskLongRunningProgressSnapshotDependencies {
	workspaceId: string;
	board: RuntimeBoardData;
	summary: RuntimeTaskSessionSummary | null;
	allWorkspaceSessions?: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	taskId: string;
	expectedTaskIncarnationCreatedAtEpochMs?: number;
	workUnitRelationReadApi?: Pick<
		ReturnType<typeof createWorkUnitRelationReadApi>,
		"getDirectlyRelatedTaskPreviewPage"
	>;
	nowEpochMs?: number;
}

const DISPATCH_BLOCK_REASON_LABELS: Record<string, string> = {
	awaiting_user_decision: "等待人工决策",
	terminal_input_contention: "终端输入框被人工占用",
	agent_turn_in_progress: "等待当前 Agent 回合结束",
	session_not_ready: "Agent 会话未就绪",
	session_restoration_in_progress: "会话正在恢复中",
	main_session_handover_in_progress: "主会话正在交接中",
	parked_awaiting_background_work: "等待已派发后台工作完成",
	explicit_stop_active: "任务已显式停止",
	task_moved_out_to_peer_instance: "任务已迁出至其他设备",
	task_in_done_column: "任务已归档在 Done 列",
	awaiting_restart_reconfirmation: "重启后等待人工复核确认",
	acp_connection_unavailable: "ACP 连接暂不可用",
};

function isEnoentError(error: unknown): boolean {
	return (
		typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT"
	);
}

function findCardAndColumn(
	board: RuntimeBoardData,
	taskId: string,
): { card: RuntimeBoardCard; columnId: RuntimeBoardColumnId } | null {
	for (const column of board.columns) {
		const card = column.cards.find((candidate) => candidate.id === taskId);
		if (card) return { card, columnId: column.id };
	}
	return null;
}

async function resolveEvidenceLinkReadability(
	link: RuntimeTaskProgressEvidenceLink,
): Promise<RuntimeTaskProgressEvidenceLink> {
	if (link.kind !== "file_path" && link.kind !== "command_execution") return link;
	if (!link.target.startsWith("/")) return link;
	try {
		await access(link.target, fsConstants.R_OK);
		return { ...link, readability: "readable" };
	} catch {
		return { ...link, readability: "missing" };
	}
}

function summarizeHandoverAndRecovery(
	card: RuntimeBoardCard,
	summary: RuntimeTaskSessionSummary | null,
	executions: readonly RuntimeProjectedTaskCommandExecution[],
) {
	const handover = card.taskMainSessionHandover;
	const isHandoverInProgress = Boolean(
		handover && handover.status !== "completed" && handover.status !== "cancelled" && handover.status !== "failed",
	);
	const handoverNote = handover
		? isHandoverInProgress
			? `主会话交接中（状态：${handover.status}）`
			: handover.status === "completed"
				? "主会话已完成交接；旧原生计划已归档，跨轮目标与实测证据继续延续。"
				: handover.status === "failed"
					? "主会话交接失败，请检查交接状态"
					: null
		: null;

	const guardState = summary?.restorationContinuationGuardState;
	const isPersistenceRecoveryActive = Boolean(
		summary?.codexNativeTurnVerificationPending ||
			guardState === "restoring_agent_conversation_without_starting_new_turn" ||
			guardState === "restored_agent_conversation_waiting_for_explicit_user_input" ||
			summary?.connectionRetry,
	);
	const persistenceRecoveryNote = summary?.codexNativeTurnVerificationPending
		? "正在核验 Codex 原生回合持久落盘状态（部分状态暂未知）"
		: summary?.connectionRetry
			? `会话连接重连中（已重试 ${summary.connectionRetry.retryCount} 次）`
			: guardState === "restoring_agent_conversation_without_starting_new_turn"
				? "正在恢复持久化会话上下文（不自动发起新回合）"
				: guardState === "restored_agent_conversation_waiting_for_explicit_user_input"
					? "会话已从重启恢复，等待人工确认或续接"
					: null;

	const transfer = card.taskPeerInstanceOwnershipTransfer;
	let peerOwnershipTransferNote: string | null = null;
	if (transfer) {
		if (transfer.role === "releasing_to_peer_instance") {
			const peerName =
				transfer.claimingPeerInstance.displayName || transfer.claimingPeerInstance.persistentKanbanInstanceId;
			peerOwnershipTransferNote =
				transfer.phase === "released"
					? `任务已迁出至对端实例（${peerName}）`
					: `任务正在迁出至对端实例（${peerName}，阶段：${transfer.phase}）`;
		} else if (transfer.role === "copied_from_peer_instance_without_release_evidence") {
			peerOwnershipTransferNote = "离线复制自对端实例，等待与源实例对账";
		} else if (transfer.role === "claimed_from_peer_instance") {
			const peerName =
				transfer.sourcePeerInstance.displayName || transfer.sourcePeerInstance.persistentKanbanInstanceId;
			peerOwnershipTransferNote = `已从对端实例（${peerName}）认领至本机执行`;
		}
	}

	const hasUnprovenSupervisorRecovery = executions.some((item) => item.unprovenSupervisorRecovery !== null);

	return {
		isHandoverInProgress,
		handoverNote,
		isPersistenceRecoveryActive,
		persistenceRecoveryNote,
		peerOwnershipTransferNote,
		hasUnprovenSupervisorRecovery,
	};
}

function buildParallelDeviceEntries(input: {
	executions: readonly RuntimeProjectedTaskCommandExecution[];
	card: RuntimeBoardCard;
	relatedTasks: Array<{
		deviceKey: string;
		deviceLabel: string;
		workspaceId: string;
		taskId: string;
		taskIncarnationCreatedAtEpochMs?: number;
		title: string;
		column: string | null;
		isOfflineOrUnknown: boolean;
		isUnverifiedPeerDeclaration?: boolean;
	}>;
}): RuntimeTaskParallelDeviceProgressEntry[] {
	const entries: RuntimeTaskParallelDeviceProgressEntry[] = [];
	const seenExecDevices = new Set<string>();

	for (const exec of input.executions) {
		const deviceLabel = resolveProgressDeviceLabel(exec);
		if (!deviceLabel) continue;
		const deviceKey = `exec:${exec.executionId}:${deviceLabel}`;
		seenExecDevices.add(deviceLabel);
		// 严格遵循「退出码/exited 不等于业务完成」：只有明确的 businessDisposition === "agent_review_ready" 才标 completed，
		// 裸 exited 无业务结果或结果缺失必须标 unknown，避免向用户渲染绿色「已就绪」假象。
		const status: RuntimeTaskParallelDeviceProgressEntry["status"] = exec.blockingReason
			? "blocked"
			: exec.activity === "waiting_for_result" ||
					exec.resultDelivery?.awaitingTransportReceipt ||
					exec.resultDelivery?.state === "known_not_submitted"
				? "waiting"
				: exec.businessDisposition === "agent_review_ready"
					? "completed"
					: exec.businessDisposition === "machine_evidence_pending" ||
							exec.businessDisposition === "agent_judgment_required"
						? "waiting"
						: exec.launchState === "running" || exec.launchState === "launching"
							? "running"
							: "unknown";
		const retrySummary =
			exec.retry.attemptsUsed > 0 || exec.retry.maxAttempts !== null || exec.retry.nextRetryAtEpochMs !== null
				? `重试 ${exec.retry.attemptsUsed}${exec.retry.maxAttempts !== null ? `/${exec.retry.maxAttempts}` : ""}${exec.retry.observationStatus === "unknown" ? " · 观察未知" : ""}`
				: null;
		entries.push({
			deviceKey,
			deviceLabel,
			sourceKind: "command_execution",
			status,
			stage:
				exec.stage ??
				(exec.launchState === "exited" && !exec.businessDisposition ? "进程已退出（结果未知）" : exec.label),
			versionOrSummary: exec.versionOrSummary,
			// 绝不拿监督心跳 updatedAtEpochMs 冒充真实业务进展时间；缺真实进展时保持 null（UI 显示「未知」）。
			lastProgressAtEpochMs: exec.lastProgressAtEpochMs,
			waitingOrBlockingReason: exec.blockingReason ?? exec.waitingOn,
			retrySummary,
		});
	}

	const objectivesByDevice = new Map<string, { open: number; blocked: number; achieved: number; updatedAt: number }>();
	for (const phase of input.card.taskDeliveryObjectivePhases ?? []) {
		if (phase.status !== "active") continue;
		for (const objective of phase.objectives) {
			if (!objective.targetDeviceLabel) continue;
			const bucket = objectivesByDevice.get(objective.targetDeviceLabel) ?? {
				open: 0,
				blocked: 0,
				achieved: 0,
				updatedAt: 0,
			};
			if (objective.status === "open") bucket.open += 1;
			else if (objective.status === "blocked") bucket.blocked += 1;
			else if (objective.status === "achieved") bucket.achieved += 1;
			bucket.updatedAt = Math.max(bucket.updatedAt, objective.updatedAt);
			objectivesByDevice.set(objective.targetDeviceLabel, bucket);
		}
	}
	for (const [deviceLabel, stats] of objectivesByDevice) {
		if (seenExecDevices.has(deviceLabel)) continue;
		const status: RuntimeTaskParallelDeviceProgressEntry["status"] =
			stats.blocked > 0 ? "blocked" : stats.open > 0 ? "waiting" : stats.achieved > 0 ? "completed" : "unknown";
		entries.push({
			deviceKey: `obj:${deviceLabel}`,
			deviceLabel,
			sourceKind: "delivery_objective",
			status,
			stage: `活跃目标：待办 ${stats.open} · 已达成 ${stats.achieved}${stats.blocked > 0 ? ` · 阻塞 ${stats.blocked}` : ""}`,
			versionOrSummary: null,
			lastProgressAtEpochMs: stats.updatedAt || null,
			waitingOrBlockingReason: stats.blocked > 0 ? `存在 ${stats.blocked} 项阻塞目标` : null,
			retrySummary: null,
		});
	}

	for (const peer of input.relatedTasks) {
		entries.push({
			deviceKey: peer.deviceKey,
			deviceLabel: peer.deviceLabel,
			sourceKind: "peer_related_task",
			status: peer.isOfflineOrUnknown
				? "unknown"
				: peer.column === "trash"
					? "completed"
					: peer.column === "in_progress"
						? "running"
						: peer.column === "review" || peer.column === "validation"
							? "waiting"
							: "unknown",
			stage: peer.title,
			versionOrSummary: peer.column ? `列：${peer.column}` : "未直连对端实时快照（状态未知）",
			lastProgressAtEpochMs: null,
			waitingOrBlockingReason: peer.isOfflineOrUnknown
				? "关系账本仅记录跨实例引用，实时状态需在目标实例或卡片查看（未知）"
				: null,
			retrySummary: null,
			relatedTaskRef: {
				workspaceId: peer.workspaceId,
				taskId: peer.taskId,
				...(peer.taskIncarnationCreatedAtEpochMs !== undefined
					? { taskIncarnationCreatedAtEpochMs: peer.taskIncarnationCreatedAtEpochMs }
					: {}),
				instanceDisplayName: peer.deviceLabel,
				column: peer.column,
				...(peer.isUnverifiedPeerDeclaration ? { isUnverifiedPeerDeclaration: true } : {}),
			},
		});
	}

	return entries;
}

export async function buildTaskLongRunningProgressSnapshot(
	deps: BuildTaskLongRunningProgressSnapshotDependencies,
): Promise<RuntimeTaskLongRunningProgressSnapshotResponse | null> {
	const found = findCardAndColumn(deps.board, deps.taskId);
	if (!found) return null;
	const { card, columnId } = found;
	if (
		deps.expectedTaskIncarnationCreatedAtEpochMs !== undefined &&
		deps.expectedTaskIncarnationCreatedAtEpochMs !== card.createdAt
	) {
		return null;
	}

	const nowEpochMs = deps.nowEpochMs ?? Date.now();
	const summary = deps.summary;
	const facets = summary
		? resolveSessionFacets(summary)
		: { turnOwner: null, liveness: "none" as const, userTurnKind: null };

	// 追踪真实存储读错误（ENOENT 属正常缺省，其余异常降级为 stale_snapshot + hasUnknown，绝不伪装 live）。
	const degradedSources: string[] = [];
	const guardSourceRead =
		<T>(sourceLabel: string, fallback: T) =>
		(error: unknown): T => {
			if (!isEnoentError(error)) {
				degradedSources.push(sourceLabel);
			}
			return fallback;
		};

	const [
		allExecutions,
		codexRolloutResult,
		pdvState,
		visualizationArtifacts,
		findingsEntries,
		promptQueue,
		pendingDecisions,
		relatedPreviewPage,
	] = await Promise.all([
		readTaskCommandExecutionsForObservation(deps.workspaceId).catch(
			guardSourceRead<TaskCommandExecutionRecord[]>("后台执行记录", []),
		),
		summary && summary.agentId === "codex" && !summary.agentNativePlanSnapshot
			? readCodexRolloutLatestNativePlanResult(summary).catch(
					guardSourceRead("Codex 原生计划", { snapshot: null, unavailableReason: "读取 Codex 转录异常（未知）" }),
				)
			: Promise.resolve({ snapshot: null, unavailableReason: null }),
		readPostDeployVerificationStateSnapshot(true).catch(guardSourceRead("部署后验证记录", null)),
		new TaskVisualizationArtifactStore()
			.list(deps.workspaceId, card.id)
			.catch(guardSourceRead<TaskVisualizationArtifact[]>("任务可视化", [])),
		readExploratoryFindingEntries(deps.workspaceId).catch(
			guardSourceRead<RuntimeExploratoryFindingEntry[]>("探索发现", []),
		),
		readWorkspaceQueuedTaskPromptDeliverySnapshot(deps.workspaceId).catch(guardSourceRead("排队消息", null)),
		readAgentRaisedPendingUserDecisions(deps.workspaceId).catch(guardSourceRead("待答决策账本", [])),
		deps.workUnitRelationReadApi
			? deps.workUnitRelationReadApi
					.getDirectlyRelatedTaskPreviewPage({
						task: {
							workUnitType: "kanban_board_card",
							workspaceId: deps.workspaceId,
							taskId: card.id,
							taskIncarnationCreatedAtEpochMs: card.createdAt,
						},
						pageSize: 12,
					})
					.catch(guardSourceRead("跨任务关系", null))
			: Promise.resolve(null),
	]);

	const matchingExecutions = allExecutions
		.filter(
			(record: TaskCommandExecutionRecord) =>
				record.taskId === card.id && record.taskIncarnationCreatedAtEpochMs === card.createdAt,
		)
		.sort(
			(left: TaskCommandExecutionRecord, right: TaskCommandExecutionRecord) =>
				right.updatedAtEpochMs - left.updatedAtEpochMs,
		);

	const mainConversationSessionId = resolveMainTaskConversationSessionId(card);
	const mainFacts =
		summary?.taskId === mainConversationSessionId && columnId !== "trash"
			? extractTaskSessionFactsForCrossProjectTaskViews(summary)
			: undefined;
	const projectedExecutions: RuntimeProjectedTaskCommandExecution[] = await Promise.all(
		matchingExecutions.map(async (record: TaskCommandExecutionRecord) => {
			const projected = projectTaskCommandExecutionProgress(
				record,
				resolveCommandDeliveryOwnership(card, mainConversationSessionId, mainFacts, record.executionId, record),
			);
			const checkedLinks = await Promise.all(projected.evidenceLinks.map(resolveEvidenceLinkReadability));
			return { ...projected, evidenceLinks: checkedLinks };
		}),
	);

	const pdvItems: RuntimeTaskVerifiedEvidenceSnapshot["pdvItems"] = [];
	if (pdvState) {
		const activeGroup = findActiveDeploymentGroupOfWorkspace(pdvState, deps.workspaceId);
		const pdvTask = activeGroup?.tasks.find((item) => item.taskId === card.id);
		if (pdvTask) {
			for (const checkItem of pdvTask.checklist) {
				pdvItems.push({
					definitionId: checkItem.id,
					title: checkItem.label,
					kind: checkItem.kind,
					verified: checkItem.checked,
					// 仅已勾选的检查项才关联验证时间，未勾项绝不误用整卡级 verifiedAt。
					verifiedAtIso:
						checkItem.checked && pdvTask.verifiedAt ? new Date(pdvTask.verifiedAt).toISOString() : null,
					runStatus: checkItem.run?.status ?? null,
					exitCode: checkItem.run?.exitCode ?? null,
					finishedAtIso: checkItem.run?.finishedAtIso ?? null,
					outputExcerpt: checkItem.run?.outputExcerpt?.slice(0, 300) ?? null,
				});
			}
		}
	}

	const ew = card.externalWorkflowRunBinding;
	const externalWorkflow: RuntimeTaskVerifiedEvidenceSnapshot["externalWorkflow"] = ew
		? {
				pluginId: ew.workflowProviderId,
				runId: ew.runId,
				availability: ew.lastObservedState?.availability ?? null,
				businessStage: ew.lastObservedState?.businessStage ?? null,
				executionQualification: ew.lastObservedState?.executionQualification ?? null,
				waitingReason: ew.lastObservedState?.waitingReason ?? null,
				observedAtEpochMs: ew.lastObservedState?.observedAtEpochMs ?? null,
				materialFilePaths: ew.lastObservedState?.materialFilePaths ?? [],
			}
		: null;

	// Findings 归属：覆盖本卡 ID、当前主会话 ID 及同卡所有侧会话/探索分支，排除已归档/被取代条目，按 updatedAt 倒序取最新 6 条。
	const ownedSessionIds = new Set<string>([card.id, mainConversationSessionId]);
	if (deps.allWorkspaceSessions) {
		for (const [sessionId, sessionSummary] of Object.entries(deps.allWorkspaceSessions)) {
			if (sessionSummary.taskConversationSessionMetadata?.workspaceTaskId === card.id) {
				ownedSessionIds.add(sessionId);
			}
		}
	}
	const taskFindings = findingsEntries
		.filter((entry: RuntimeExploratoryFindingEntry) => {
			if (entry.findingStatus === "archived" || entry.findingStatus === "superseded") return false;
			if (entry.originConversationSessionTaskId && ownedSessionIds.has(entry.originConversationSessionTaskId)) {
				return true;
			}
			return entry.provenanceLinks.some((link) => ownedSessionIds.has(link.conversationSessionTaskId));
		})
		.sort((left, right) => right.updatedAt - left.updatedAt);

	const findingsSummary: RuntimeTaskVerifiedEvidenceSnapshot["findingsSummary"] = {
		totalCount: taskFindings.length,
		acceptedCount: taskFindings.filter((entry: RuntimeExploratoryFindingEntry) => entry.findingStatus === "active")
			.length,
		pendingCount: taskFindings.filter(
			(entry: RuntimeExploratoryFindingEntry) => entry.findingStatus === "suggested_pending_confirmation",
		).length,
		recentItems: taskFindings.slice(0, 6).map((entry: RuntimeExploratoryFindingEntry) => ({
			findingId: entry.findingId,
			title: entry.findingTitle,
			status: entry.findingStatus,
			provenanceCount: entry.provenanceLinks.length,
		})),
	};

	const executionEvidenceMap = new Map<string, RuntimeTaskProgressEvidenceLink>();
	for (const exec of projectedExecutions) {
		for (const link of exec.evidenceLinks) {
			if (!executionEvidenceMap.has(link.target)) executionEvidenceMap.set(link.target, link);
		}
	}

	// 跨实例关联任务：统一使用 `<owningPersistentKanbanInstanceId>~<workspaceId>` 限定 ID + 去重，防止点击打开本机同名项目错卡。
	const relatedPeerTasks: Parameters<typeof buildParallelDeviceEntries>[0]["relatedTasks"] = [];
	const seenPeerTaskKeys = new Set<string>();
	if (relatedPreviewPage) {
		const displayNameByInstanceId = new Map<string, string>();
		for (const other of relatedPreviewPage.otherKanbanInstanceWorkUnits ?? []) {
			if (other.owningKanbanInstanceDisplayName) {
				displayNameByInstanceId.set(
					other.workUnit.owningPersistentKanbanInstanceId,
					other.owningKanbanInstanceDisplayName,
				);
			}
			const nested = other.workUnit.workUnitInOwningKanbanInstanceNamespace;
			if (nested.workUnitType !== "kanban_board_card") continue;
			const qualifiedWorkspaceId = buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: other.workUnit.owningPersistentKanbanInstanceId,
				workspaceId: nested.workspaceId,
			});
			const dedupeKey = `${qualifiedWorkspaceId}::${nested.taskId}`;
			if (seenPeerTaskKeys.has(dedupeKey)) continue;
			seenPeerTaskKeys.add(dedupeKey);
			const hasUnverifiedRelation = other.relations.some(
				(rel) => rel.anchorIdentityDeclaredByOtherKanbanInstanceUnverified === true,
			);
			relatedPeerTasks.push({
				deviceKey: `peer:${dedupeKey}`,
				deviceLabel: other.owningKanbanInstanceDisplayName ?? other.workUnit.owningPersistentKanbanInstanceId,
				workspaceId: qualifiedWorkspaceId,
				taskId: nested.taskId,
				taskIncarnationCreatedAtEpochMs: nested.taskIncarnationCreatedAtEpochMs,
				title: `任务 ${nested.taskId}`,
				column: null,
				isOfflineOrUnknown: true,
				isUnverifiedPeerDeclaration: hasUnverifiedRelation,
			});
		}
		for (const localOrPeer of relatedPreviewPage.entries ?? []) {
			if (!localOrPeer.task.workspaceId.includes("~")) continue;
			const dedupeKey = `${localOrPeer.task.workspaceId}::${localOrPeer.task.taskId}`;
			if (seenPeerTaskKeys.has(dedupeKey)) continue;
			seenPeerTaskKeys.add(dedupeKey);
			const [instanceId] = localOrPeer.task.workspaceId.split("~");
			relatedPeerTasks.push({
				deviceKey: `peer:${dedupeKey}`,
				deviceLabel: (instanceId ? displayNameByInstanceId.get(instanceId) : undefined) ?? instanceId ?? "对端实例",
				workspaceId: localOrPeer.task.workspaceId,
				taskId: localOrPeer.task.taskId,
				taskIncarnationCreatedAtEpochMs: localOrPeer.task.taskIncarnationCreatedAtEpochMs,
				title: localOrPeer.title ?? `任务 ${localOrPeer.task.taskId}`,
				column: localOrPeer.lastKnownBoardColumnId ?? null,
				isOfflineOrUnknown: !localOrPeer.identityKnownToLedger,
			});
		}
	}

	const parallelDevices = buildParallelDeviceEntries({
		executions: projectedExecutions,
		card,
		relatedTasks: relatedPeerTasks,
	});

	// 兼容主会话交接后的 sessionId 与原 card.id
	const openDecisionsForTask = pendingDecisions.filter(
		(decision) =>
			(decision.taskId === card.id || decision.taskId === mainConversationSessionId) &&
			decision.status === "pending",
	);
	const queuedForTask = (promptQueue?.entriesByTaskId[mainConversationSessionId] ?? []).filter(
		(entry: QueuedTaskPromptDeliveryEntry) =>
			entry.deliveryState === "queued" ||
			entry.deliveryState === "claimed_for_dispatch" ||
			entry.deliveryState === "handed_to_transport",
	);

	let waitingOn: string | null = null;
	let blockingReason: string | null = null;
	let blockingSeverity: RuntimeTaskProgressBlockingSeverity = "none";
	let retrySummary: string | null = null;
	let nextStep: string | null = null;

	const autoCont = summary?.automaticAgentFailureContinuation;
	const autoContBlocked = Boolean(autoCont && (autoCont.phase === "failed" || autoCont.phase === "expired"));
	const autoContRetrying = Boolean(
		autoCont &&
			(autoCont.phase === "waiting_backoff" ||
				autoCont.phase === "waiting_machine_evidence" ||
				autoCont.phase === "sending" ||
				autoCont.phase === "reconciling_acceptance"),
	);
	const activeRunningExec = selectPrimaryExecution(projectedExecutions);

	if (openDecisionsForTask.length > 0) {
		const firstDecision = openDecisionsForTask[0];
		blockingSeverity = openDecisionsForTask.some((item) => item.decisionKind === "tool_permission_request")
			? "blocked"
			: "warning";
		waitingOn = "人工拍板（模态待答）";
		blockingReason = firstDecision?.questionMarkdown?.trim().slice(0, 160) || "Agent 正在等待你的答复或权限审批";
		nextStep = "在主会话回复待决问题或审批权限";
	} else if (
		facets.turnOwner === "user" &&
		(facets.userTurnKind === "plan_review" ||
			facets.userTurnKind === "permission" ||
			facets.userTurnKind === "question" ||
			facets.userTurnKind === "needs_input")
	) {
		// 决策账本刻意不存 plan_review；基于 Session Facets 兜底映射模态待答，与跨项目列表摘要保持严格一致。
		blockingSeverity = facets.userTurnKind === "permission" ? "blocked" : "warning";
		waitingOn =
			facets.userTurnKind === "plan_review"
				? "等待计划确认（plan_review）"
				: facets.userTurnKind === "permission"
					? "等待权限审批（permission）"
					: facets.userTurnKind === "question"
						? "等待人工答复（question）"
						: "等待用户输入（needs_input）";
		blockingReason = waitingOn;
		nextStep = "前往主会话审阅计划或回复 Agent";
	} else if (autoContBlocked && autoCont) {
		blockingSeverity = "blocked";
		waitingOn = "人工介入";
		blockingReason = autoCont.blockingReason ?? `自动失败续跑已停止（原因：${autoCont.reason}）`;
		retrySummary = `已自动重试 ${autoCont.attemptCount} 次后停止`;
	} else if (autoContRetrying && autoCont) {
		blockingSeverity = "warning";
		waitingOn = "失败自动退避重试";
		blockingReason = autoCont.blockingReason ?? `上游异常（${autoCont.reason}），等待退避重试`;
		retrySummary = `计划第 ${autoCont.attemptCount + 1} 次自动重试`;
	} else if (summary?.terminalDeliveryContention) {
		blockingSeverity = "warning";
		waitingOn = "终端输入框空闲";
		blockingReason = summary.terminalDeliveryContention.inputBoxHasUncommittedText
			? "程序化消息投递被人工输入框草稿暂挂"
			: "正在等待终端输入框可安全写入";
	} else if (activeRunningExec) {
		waitingOn = activeRunningExec.waitingOn ?? `后台执行：${activeRunningExec.label}`;
		blockingReason = activeRunningExec.blockingReason;
		blockingSeverity = activeRunningExec.blockingReason ? "blocked" : "waiting";
		nextStep = activeRunningExec.nextStep;
		if (activeRunningExec.retry.attemptsUsed > 0 || activeRunningExec.retry.maxAttempts !== null) {
			retrySummary = `恢复重试 ${activeRunningExec.retry.attemptsUsed}${activeRunningExec.retry.maxAttempts !== null ? `/${activeRunningExec.retry.maxAttempts}` : ""}`;
		}
	} else if (queuedForTask.length > 0) {
		const firstQueued = queuedForTask[0];
		const needsRestartConfirm = Boolean(
			firstQueued &&
				firstQueued.survivedRuntimeRestartAtEpochMs !== null &&
				firstQueued.humanReconfirmedAfterRuntimeRestartAtEpochMs === null,
		);
		const agentTurnFailureHold =
			firstQueued && summary
				? resolveQueuedTaskPromptAgentTurnFailureDeliveryHold(firstQueued, summary, nowEpochMs)
				: null;
		blockingSeverity = needsRestartConfirm ? "warning" : "waiting";
		waitingOn = `排队消息（${queuedForTask.length} 条）`;
		// 这份快照 agent 也能读到，所以只说「因错误停下」，不提是不是订阅限额。
		blockingReason = needsRestartConfirm
			? (DISPATCH_BLOCK_REASON_LABELS.awaiting_restart_reconfirmation ?? "重启后等待确认")
			: agentTurnFailureHold
				? "上一轮因错误停下，消息等它恢复后再投递"
				: "等待当前回合或前置条件满足后投递";
	} else if (columnId !== "trash" && facets.turnOwner === "agent" && summary?.awaitingDispatchedBackgroundWork) {
		blockingSeverity = "waiting";
		waitingOn = summary.awaitingDispatchedBackgroundWork.label ?? "已派发后台任务";
	} else if (externalWorkflow?.waitingReason) {
		blockingSeverity = "waiting";
		waitingOn = `外部工作流（${externalWorkflow.pluginId}）`;
		blockingReason = externalWorkflow.waitingReason;
	}

	const nativePlan = resolveNativePlanSnapshotForDisplay(summary, {
		...(codexRolloutResult.snapshot !== null ? { overrideSnapshot: codexRolloutResult.snapshot } : {}),
		codexRolloutUnavailableReason: codexRolloutResult.unavailableReason,
	});
	const turnProgress = partitionAgentWorkProgressEntriesByTurn(summary);
	const handoverAndRecovery = summarizeHandoverAndRecovery(card, summary, projectedExecutions);

	const candidateRealProgressTimes = [
		summary?.lastEffectiveAgentConversationActivityObservation?.observedAtMs ?? null,
		turnProgress.currentTurnEntries.at(-1)?.updatedAt ?? null,
		turnProgress.earlierEntries.at(-1)?.updatedAt ?? null,
		...projectedExecutions.map((item: RuntimeProjectedTaskCommandExecution) => item.lastProgressAtEpochMs),
	].filter((value): value is number => value !== null);
	const lastRealProgressAtEpochMs =
		candidateRealProgressTimes.length > 0 ? Math.max(...candidateRealProgressTimes) : null;
	const lastHeartbeatAtEpochMs = summary?.lastOutputAt ?? summary?.updatedAt ?? null;

	const hasDegradedSources = degradedSources.length > 0;
	const digest = buildTaskLongRunningProgressDigest({
		deliveryObjectivePhases: card.taskDeliveryObjectivePhases,
		backgroundExecutions: projectedExecutions,
		parallelDeviceCount: parallelDevices.length,
		blockingHeadline: blockingReason ?? waitingOn,
		blockingSeverity,
		lastProgressAtEpochMs: lastRealProgressAtEpochMs,
		hasUnknownData:
			hasDegradedSources ||
			Boolean(codexRolloutResult.unavailableReason) ||
			projectedExecutions.some((item) => item.activity !== "history" && item.unknownFields.length > 0) ||
			parallelDevices.some((item) => item.status === "unknown" || item.status === "offline"),
	});

	return {
		ok: true,
		taskId: card.id,
		workspaceId: deps.workspaceId,
		taskTitle: card.title,
		taskDescription: card.taskDescription?.trim() || null,
		taskColumn: columnId,
		taskIncarnationCreatedAtEpochMs: card.createdAt,
		taskCardUpdatedAt: card.updatedAt,
		observedAtEpochMs: nowEpochMs,
		freshness: hasDegradedSources
			? {
					status: "stale_snapshot",
					reason: `部分持久存储暂不可读（${degradedSources.join("、")}），对应区块按未知处理。`,
					snapshotObservedAtEpochMs: nowEpochMs,
				}
			: {
					status: "live",
					reason: null,
					snapshotObservedAtEpochMs: nowEpochMs,
				},
		handoverAndRecovery,
		liveStatus: {
			turnOwner: facets.turnOwner,
			liveness: facets.liveness,
			userTurnKind: facets.userTurnKind,
			agentId: summary?.agentId ?? card.agentId ?? null,
			sessionTransport: summary?.sessionTransport ?? null,
			startedAtEpochMs: summary?.startedAt ?? card.createdAt,
			lastRealProgressAtEpochMs,
			lastHeartbeatAtEpochMs,
			waitingOn,
			blockingReason,
			blockingSeverity,
			retrySummary,
			nextStep,
		},
		nativePlan,
		turnProgress,
		deliveryObjectivePhases: card.taskDeliveryObjectivePhases ?? [],
		backgroundExecutions: projectedExecutions,
		parallelDevices,
		verifiedEvidence: {
			pdvItems,
			externalWorkflow,
			visualizations: visualizationArtifacts.map((artifact: TaskVisualizationArtifact) => ({
				artifactId: artifact.visualizationArtifactId,
				title: artifact.title,
				version: artifact.versionNumber,
				publishedAtEpochMs: artifact.publishedAtMs,
			})),
			findingsSummary,
			executionEvidenceLinks: [...executionEvidenceMap.values()],
		},
		digest,
	};
}
