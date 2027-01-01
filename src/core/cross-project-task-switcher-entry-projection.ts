import { collectTaskConversationSessionActivityObservations } from "./agent-conversation-activity-observation";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeInitiative,
	RuntimeOwnedBackgroundWorkWaitingStatus,
	RuntimeTaskSessionSummary,
	TaskCommandExecutionRecord,
	TaskEditorCreationSubmissionStatus,
} from "./api-contract";
import { resolveTaskDescriptionLastUpdatedAt } from "./backlog-task-description-last-updated-ordering";
import {
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
	isTaskCardWithinCrossProjectTaskSwitcherActivityScope,
} from "./cross-project-recently-active-task-switcher-section-assignment";
import {
	buildTaskActivityDetailFromBoardCardAndTaskSessionFacts,
	extractTaskSessionFactsForCrossProjectTaskViews,
	resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership,
	type TaskSessionFactsForCrossProjectTaskViews,
} from "./in-progress-task-detail-projection";
import { hasTaskCardMainSessionLaunchHistory } from "./session-activity";
import {
	buildTaskLongRunningProgressDigest,
	hasMeaningfulTaskLongRunningProgressDigest,
	hasTaskCommandResult,
	projectTaskCommandExecutionProgress,
	resolveProgressDeviceLabel,
	selectPrimaryExecution,
} from "./task-long-running-progress-projection";
import { resolveMainTaskConversationSessionId } from "./task-main-conversation-session-binding";

// 跨项目「最近活跃任务」切换面板的条目投影（docs/context-cross-project-recently-active-task-switcher.md）。
//
// 取景（哪些卡进 projects_updated 广播）的判据在 core 的 isTaskCardWithinCrossProjectTaskSwitcherActivityScope——
// 前端合并扩展快照时用同一判据剔除已失效条目，故不在这里另写一份。
// 全 review 列有几百张卡，不设时间窗的话每 150ms 一次的广播会背着它们全量跑。时间窗外的卡由统一视图的 30 天 / 全部时间窗按需查询。
// 纯函数、只依赖 core：浏览器也用它把远端成员的整板投影成条目（统一视图的数据源层）。
//
// 纯函数：无 I/O，now 由调用方注入。

function buildCrossProjectTaskSwitcherEntryFromBoardCard(
	card: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId,
	sessionFacts: TaskSessionFactsForCrossProjectTaskViews | undefined,
	lastOpenedByUserAt: number | null,
	initiativesById: ReadonlyMap<string, RuntimeInitiative> | undefined,
): RuntimeCrossProjectTaskSwitcherEntry {
	const initiative = card.taskInitiativeId ? initiativesById?.get(card.taskInitiativeId) : undefined;
	const activity = buildTaskActivityDetailFromBoardCardAndTaskSessionFacts(card, sessionFacts);
	const backlogTaskHasLaunchHistory =
		columnId === "backlog"
			? hasTaskCardMainSessionLaunchHistory(
					card,
					sessionFacts?.hasPriorConversation === true,
					sessionFacts?.ownedBackgroundWaitRuntimeSessionIncarnationId,
				)
			: undefined;
	return {
		...activity,
		columnId,
		backlogTaskHasLaunchHistory,
		// 首启前沿用原卡选择，避免旧的失败尝试覆盖刚保存的 Agent。
		agentId: backlogTaskHasLaunchHistory === false ? (card.agentId ?? null) : activity.agentId,
		taskShelvingState: card.taskShelvingState,
		userTurnKind: sessionFacts?.userTurnKind ?? null,
		...(sessionFacts?.nativeChatInactive ? { nativeChatInactive: sessionFacts.nativeChatInactive } : {}),
		...(sessionFacts?.nativePlanDecisionId ? { nativePlanDecisionId: sessionFacts.nativePlanDecisionId } : {}),
		...(sessionFacts?.interruption ? { interruption: sessionFacts.interruption } : {}),
		...(sessionFacts?.startupBlocker ? { startupBlocker: sessionFacts.startupBlocker } : {}),
		...(sessionFacts?.agentTurnFailureType ? { agentTurnFailureType: sessionFacts.agentTurnFailureType } : {}),
		isParkedAwaitingDispatchedBackgroundWork: sessionFacts?.isParkedAwaitingDispatchedBackgroundWork ?? false,
		...(sessionFacts?.activeBackgroundWork ? { activeBackgroundWork: sessionFacts.activeBackgroundWork } : {}),
		codexNativeTurnVerificationPending: sessionFacts?.codexNativeTurnVerificationPending ?? undefined,
		taskDescriptionLastUpdatedAt: resolveTaskDescriptionLastUpdatedAt(card),
		lastOpenedByUserAt,
		pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null,
		taskPinboardPinReason: card.taskPinboardPinReason ?? null,
		taskPinboardPinRevisitWithinMs: card.taskPinboardPinRevisitWithinMs ?? null,
		taskInitiative: card.taskInitiativeId
			? {
					initiativeId: card.taskInitiativeId,
					availability: initiative ? "available" : "unavailable",
					title: initiative?.title ?? null,
					isArchived: initiative ? initiative.archivedAt !== null : null,
				}
			: null,
		lastMainAgentConversationModelRequestDispatchObservation:
			sessionFacts?.lastMainAgentConversationModelRequestDispatchObservation ?? null,
		agentProcessStartedAt: sessionFacts?.agentProcessStartedAt ?? null,
		agentSessionHasNoEstablishedAcpConnection: sessionFacts?.agentSessionHasNoEstablishedAcpConnection ?? false,
		baseRef: card.baseRef,
		...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
		...(card.taskPeerInstanceOwnershipTransfer
			? { taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer }
			: {}),
	};
}

export type OwnedBackgroundWorkWaitingProjectionExecution = Pick<
	TaskCommandExecutionRecord,
	| "taskId"
	| "taskIncarnationCreatedAtEpochMs"
	| "originatingConversationSessionId"
	| "originatingNativeSessionId"
	| "originatingRuntimeSessionIncarnationId"
	| "requiresOriginatingSessionBinding"
	| "parkOwned"
	| "revokedAtEpochMs"
	| "launchState"
	| "businessDisposition"
>;

export function resolveCommandDeliveryOwnership(
	card: RuntimeBoardCard,
	mainSessionId: string,
	facts: TaskSessionFactsForCrossProjectTaskViews | undefined,
	executionId: string,
	record: OwnedBackgroundWorkWaitingProjectionExecution,
): "waiting" | "current" | "other" {
	if (
		!facts ||
		record.taskId !== card.id ||
		record.taskIncarnationCreatedAtEpochMs !== card.createdAt ||
		record.originatingConversationSessionId !== mainSessionId ||
		record.originatingNativeSessionId !== facts.nativeSessionId ||
		(record.requiresOriginatingSessionBinding &&
			record.originatingRuntimeSessionIncarnationId !== facts.ownedBackgroundWaitRuntimeSessionIncarnationId)
	)
		return "other";
	return facts.turnOwner === "agent" &&
		facts.isParkedAwaitingDispatchedBackgroundWork &&
		facts.stoppedMainTurnOwnedCommandExecutionIds?.includes(executionId) &&
		record.parkOwned &&
		record.revokedAtEpochMs === null &&
		record.businessDisposition !== "cancelled"
		? "waiting"
		: "current";
}

export function resolveOwnedBackgroundWorkWaitingStatus(
	card: RuntimeBoardCard,
	mainSessionId: string,
	facts: TaskSessionFactsForCrossProjectTaskViews | undefined,
	executionsById: ReadonlyMap<string, OwnedBackgroundWorkWaitingProjectionExecution> | undefined,
): RuntimeOwnedBackgroundWorkWaitingStatus | undefined {
	const ownedExecutions = (facts?.stoppedMainTurnOwnedCommandExecutionIds ?? []).flatMap((id) => {
		const record = executionsById?.get(id);
		return record && resolveCommandDeliveryOwnership(card, mainSessionId, facts, id, record) === "waiting"
			? [record]
			: [];
	});
	const pending = ownedExecutions.filter((record) => !hasTaskCommandResult(record.businessDisposition));
	if (pending.some((record) => record.businessDisposition === "machine_evidence_pending"))
		return "waiting_for_machine_evidence";
	if (pending.some((record) => record.launchState === "running" || record.launchState === "launching"))
		return "background_execution_running";
	if (pending.length > 0) return "waiting_for_machine_evidence";
	if (ownedExecutions.length > 0) return "waiting_for_result_continuation";
	return undefined;
}

export function collectCrossProjectTaskSwitcherEntriesFromBoard(input: {
	board: RuntimeBoardData;
	sessionFactsByTaskId: ReadonlyMap<string, TaskSessionFactsForCrossProjectTaskViews>;
	lastOpenedByUserAtByTaskId: ReadonlyMap<string, number>;
	initiativesById?: ReadonlyMap<string, RuntimeInitiative>;
	nowMs: number;
	// null 表示不按时间截取（统一视图选「全部」时按需查询、或浏览器侧投影远端成员整板后再由客户端取景）。
	activityHorizonMs: number | null;
	executionsById?: ReadonlyMap<string, OwnedBackgroundWorkWaitingProjectionExecution>;
	taskEditorCreationAgentStartupProgressByTaskId?: ReadonlyMap<string, TaskEditorCreationSubmissionStatus>;
	// 已迁到另一台实例的墓碑卡（只读，迁移后的卡在对方实例上）是否产出条目。界面的广播与「显示更早」要带上：
	// Recent 选了「已迁出」筛选时才显示，其余分组一律不收（section-assignment）。CLI 的全项目分组查询不带，
	// 输出与以前一致。
	includesCardsMovedOutToPeerInstance?: boolean;
}): RuntimeCrossProjectTaskSwitcherEntry[] {
	const activityHorizonStartAt =
		input.activityHorizonMs === null ? Number.NEGATIVE_INFINITY : input.nowMs - input.activityHorizonMs;
	const entries: RuntimeCrossProjectTaskSwitcherEntry[] = [];
	// 同一广播按 owner 只分组一次；避免每张卡都重新扫描全部 session。
	const sessionActivityFactsByOwningCardId = new Map<
		string,
		Array<TaskSessionFactsForCrossProjectTaskViews & { taskId: string }>
	>();
	for (const [taskId, facts] of input.sessionFactsByTaskId) {
		const owningCardId = facts.taskConversationSessionMetadata?.workspaceTaskId ?? taskId;
		const group = sessionActivityFactsByOwningCardId.get(owningCardId) ?? [];
		group.push({ taskId, ...facts });
		sessionActivityFactsByOwningCardId.set(owningCardId, group);
	}
	for (const column of input.board.columns) {
		for (const card of column.cards) {
			if (!input.includesCardsMovedOutToPeerInstance && isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(card))
				continue;
			const mainSessionId = resolveMainTaskConversationSessionId(card);
			const mainSessionFacts = resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership(
				card,
				input.sessionFactsByTaskId,
			);
			const entry = buildCrossProjectTaskSwitcherEntryFromBoardCard(
				card,
				column.id,
				mainSessionFacts,
				input.lastOpenedByUserAtByTaskId.get(card.id) ?? null,
				input.initiativesById,
			);
			const sessionActivityFacts = sessionActivityFactsByOwningCardId.get(card.id) ?? [];
			const startupProgress = input.taskEditorCreationAgentStartupProgressByTaskId?.get(card.id);
			if (
				startupProgress &&
				!card.mostRecentlyLaunchedAgentSessionAgentId &&
				isCrossProjectTaskSwitcherEntryPreparingAgentStartup({
					...entry,
					taskEditorCreationAgentStartupProgress: startupProgress,
				})
			)
				entry.taskEditorCreationAgentStartupProgress = startupProgress;
			const ownedBackgroundWorkWaitingStatus =
				column.id === "trash"
					? undefined
					: resolveOwnedBackgroundWorkWaitingStatus(card, mainSessionId, mainSessionFacts, input.executionsById);
			if (ownedBackgroundWorkWaitingStatus)
				entry.ownedBackgroundWorkWaitingStatus = ownedBackgroundWorkWaitingStatus;
			const taskProjectedExecutions =
				column.id === "trash" || !input.executionsById
					? []
					: [...input.executionsById.values()]
							.filter(
								(record): record is TaskCommandExecutionRecord =>
									record.taskId === card.id &&
									record.taskIncarnationCreatedAtEpochMs === card.createdAt &&
									"specification" in record &&
									"createdAtEpochMs" in record,
							)
							.map((record) =>
								projectTaskCommandExecutionProgress(
									record,
									resolveCommandDeliveryOwnership(
										card,
										mainSessionId,
										mainSessionFacts,
										record.executionId,
										record,
									),
								),
							);
			const deviceLabels = new Set<string>();
			for (const exec of taskProjectedExecutions) {
				const label = resolveProgressDeviceLabel(exec);
				if (label) deviceLabels.add(label);
			}
			for (const phase of card.taskDeliveryObjectivePhases ?? []) {
				if (phase.status !== "active") continue;
				for (const obj of phase.objectives) {
					if (obj.targetDeviceLabel) deviceLabels.add(obj.targetDeviceLabel);
				}
			}
			const autoCont = mainSessionFacts?.automaticAgentFailureContinuation;
			const autoContBlocked = Boolean(autoCont && (autoCont.phase === "failed" || autoCont.phase === "expired"));
			const autoContRetrying = Boolean(
				autoCont &&
					(autoCont.phase === "waiting_backoff" ||
						autoCont.phase === "waiting_machine_evidence" ||
						autoCont.phase === "sending" ||
						autoCont.phase === "reconciling_acceptance"),
			);
			// 目录信任由卡片专门提示，不再叠一条通用的等待用户输入。
			const needsInput = mainSessionFacts?.userTurnKind === "needs_input" && !mainSessionFacts.startupBlocker;
			const blockingSeverity =
				autoContBlocked || mainSessionFacts?.userTurnKind === "permission"
					? "blocked"
					: autoContRetrying ||
							mainSessionFacts?.userTurnKind === "question" ||
							mainSessionFacts?.userTurnKind === "plan_review" ||
							needsInput
						? "warning"
						: ownedBackgroundWorkWaitingStatus === "waiting_for_machine_evidence"
							? "waiting"
							: "none";
			const primary = selectPrimaryExecution(taskProjectedExecutions);
			const blockingHeadline = autoContBlocked
				? (autoCont?.blockingReason ?? "自动续跑受阻")
				: autoContRetrying
					? `自动重试 ${autoCont?.attemptCount ?? 0}`
					: mainSessionFacts?.userTurnKind === "permission"
						? "等待权限审批"
						: mainSessionFacts?.userTurnKind === "question"
							? "等待人工答复"
							: mainSessionFacts?.userTurnKind === "plan_review"
								? "等待计划确认"
								: needsInput
									? "等待用户输入"
									: (primary?.blockingReason ??
										primary?.waitingOn ??
										(ownedBackgroundWorkWaitingStatus === "waiting_for_machine_evidence"
											? "等待机器证据"
											: ownedBackgroundWorkWaitingStatus === "background_execution_running"
												? "后台执行中"
												: ownedBackgroundWorkWaitingStatus === "waiting_for_result_continuation"
													? "等待结果接续"
													: null));
			const progressDigest = buildTaskLongRunningProgressDigest({
				deliveryObjectivePhases: card.taskDeliveryObjectivePhases,
				backgroundExecutions: taskProjectedExecutions,
				parallelDeviceCount: deviceLabels.size,
				blockingSeverity,
				blockingHeadline,
				lastProgressAtEpochMs:
					mainSessionFacts?.lastEffectiveAgentConversationActivityObservation?.observedAtMs ??
					mainSessionFacts?.lastConversationProgressObservation?.observedAtMs ??
					null,
			});
			if (hasMeaningfulTaskLongRunningProgressDigest(progressDigest)) {
				entry.longRunningProgressDigest = progressDigest;
			}
			entry.taskConversationSessionActivityObservations = collectTaskConversationSessionActivityObservations(
				card,
				mainSessionFacts && !sessionActivityFacts.some((facts) => facts.taskId === mainSessionId)
					? [...sessionActivityFacts, { taskId: mainSessionId, ...mainSessionFacts }]
					: sessionActivityFacts,
			);
			if (isTaskCardWithinCrossProjectTaskSwitcherActivityScope(entry, activityHorizonStartAt)) {
				entries.push(entry);
			}
		}
	}
	return entries;
}

/**
 * 浏览器侧把整板投影成条目（统一任务视图的数据源层）：浏览器持有整板的远端项目（远端当前项目的状态流、同源组里
 * 其他设备的成员整板）不必等 10 秒一刷的项目目录。会话摘要按服务端同一口径抽取事实。整板与会话摘要里没有的
 * 运行时事实由调用方传入同一项目的目录条目承接：「我最后打开」时间，以及只在所属运行时内存里的「正在启动」进度
 * 与「等待所属后台工作」状态（只承接同一代次的卡，同号新卡不继承旧卡的状态；后台等待还要整板里的会话摘要
 * 仍是 agent 持有回合且 park 着）。取景交给客户端统一的时间窗，这里不截取。
 */
export function collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries(input: {
	board: RuntimeBoardData;
	sessionSummariesByTaskId: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	directoryEntriesOfSameProject: readonly RuntimeCrossProjectTaskSwitcherEntry[];
	nowMs: number;
}): RuntimeCrossProjectTaskSwitcherEntry[] {
	const cardCreatedAtByTaskId = new Map<string, number>();
	for (const column of input.board.columns) {
		for (const card of column.cards) cardCreatedAtByTaskId.set(card.id, card.createdAt);
	}
	const lastOpenedByUserAtByTaskId = new Map<string, number>();
	const sameIncarnationDirectoryEntryByTaskId = new Map<string, RuntimeCrossProjectTaskSwitcherEntry>();
	const taskEditorCreationAgentStartupProgressByTaskId = new Map<string, TaskEditorCreationSubmissionStatus>();
	for (const directoryEntry of input.directoryEntriesOfSameProject) {
		if (cardCreatedAtByTaskId.get(directoryEntry.taskId) !== directoryEntry.createdAt) continue;
		if (directoryEntry.lastOpenedByUserAt !== null)
			lastOpenedByUserAtByTaskId.set(directoryEntry.taskId, directoryEntry.lastOpenedByUserAt);
		sameIncarnationDirectoryEntryByTaskId.set(directoryEntry.taskId, directoryEntry);
		if (directoryEntry.taskEditorCreationAgentStartupProgress)
			taskEditorCreationAgentStartupProgressByTaskId.set(
				directoryEntry.taskId,
				directoryEntry.taskEditorCreationAgentStartupProgress,
			);
	}
	const entries = collectCrossProjectTaskSwitcherEntriesFromBoard({
		board: input.board,
		sessionFactsByTaskId: new Map(
			Object.entries(input.sessionSummariesByTaskId).map(([taskId, summary]) => [
				taskId,
				extractTaskSessionFactsForCrossProjectTaskViews(summary),
			]),
		),
		lastOpenedByUserAtByTaskId,
		nowMs: input.nowMs,
		activityHorizonMs: null,
		taskEditorCreationAgentStartupProgressByTaskId,
		includesCardsMovedOutToPeerInstance: true,
	});
	for (const entry of entries) {
		const directoryEntry = sameIncarnationDirectoryEntryByTaskId.get(entry.taskId);
		if (entry.taskInitiative && entry.taskInitiative.initiativeId === directoryEntry?.taskInitiative?.initiativeId) {
			entry.taskInitiative = directoryEntry.taskInitiative;
		}
		const ownedBackgroundWorkWaitingStatus = directoryEntry?.ownedBackgroundWorkWaitingStatus;
		// 服务端同口径：Done 卡不算在等待所属后台工作；整板里更新的会话摘要已不是「agent 持有回合且 park 着」时
		// （已恢复运行、或已交还回合），目录里的旧等待状态不再成立。条目里没有能区分「哪一轮 park」的字段（停止
		// 边沿 agentResponseGenerationStopped 已退役、写摘要时删除），目录刷新之前又换了一轮 park 的，最多沿用
		// 旧状态一个目录刷新周期（≤10 秒）。
		if (
			ownedBackgroundWorkWaitingStatus &&
			entry.columnId !== "trash" &&
			entry.turnOwner === "agent" &&
			entry.isParkedAwaitingDispatchedBackgroundWork &&
			!entry.ownedBackgroundWorkWaitingStatus
		)
			entry.ownedBackgroundWorkWaitingStatus = ownedBackgroundWorkWaitingStatus;
		// Done 列卡一律不继承旧目录轻摘要；非 Done 卡仅增量合并整板缺失的后台执行计数与设备数，绝不用旧目录整包覆盖最新的目标完成比或已解除的阻塞态。
		const directoryDigest = directoryEntry?.longRunningProgressDigest;
		if (entry.columnId !== "trash" && directoryDigest && directoryDigest.bg > 0) {
			if (!entry.longRunningProgressDigest) {
				entry.longRunningProgressDigest = {
					t: 0,
					a: 0,
					o: 0,
					b: 0,
					ar: 0,
					bg: directoryDigest.bg,
					dv: directoryDigest.dv,
					s: directoryDigest.s === "blocked" ? "blocked" : "waiting",
					h: directoryDigest.h,
					lp: directoryDigest.lp,
					u: directoryDigest.u,
				};
			} else if (directoryDigest.bg > entry.longRunningProgressDigest.bg) {
				entry.longRunningProgressDigest = {
					...entry.longRunningProgressDigest,
					bg: directoryDigest.bg,
					dv: Math.max(entry.longRunningProgressDigest.dv, directoryDigest.dv),
					...(entry.longRunningProgressDigest.s === "none"
						? {
								s: directoryDigest.s === "blocked" ? "blocked" : "waiting",
								h: entry.longRunningProgressDigest.h ?? directoryDigest.h,
							}
						: {}),
					u: entry.longRunningProgressDigest.u || directoryDigest.u,
				};
			}
		}
	}
	return entries;
}
