// 监控测试用的自造数据。卡号、项目、来源标记全部是编出来的，不对应任何真实任务。

import type {
	DispatchedWorkMonitoringStore,
	MonitoringHeartbeat,
} from "../../../src/dispatched-work-monitoring/monitoring-store";
import type {
	MonitoringObservation,
	ObservedCommandExecution,
	ObservedDelivery,
	ObservedSession,
	ObservedTask,
} from "../../../src/dispatched-work-monitoring/observation";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import type { RuleFinding } from "../../../src/dispatched-work-monitoring/rules";
import { createEmptyScorecard, type MonitoringScorecard } from "../../../src/dispatched-work-monitoring/scorecard";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
/** 所有夹具的「现在」。 */
export const NOW = Date.UTC(2031, 2, 4, 9, 0, 0);
export const WORKSPACE = "demo-workspace";
/** 派活的那张卡（编排方）。 */
export const ORCHESTRATOR = {
	kind: "task",
	workspaceId: WORKSPACE,
	taskId: "orch1",
	taskCreatedAt: NOW - 48 * HOUR,
} as const;

/** 一个健康的会话：活着、刚把回合交还、最后一条进展是已完成。 */
export function buildSession(overrides: Partial<ObservedSession> = {}): ObservedSession {
	return {
		conversationSessionId: "card1",
		incarnationId: "incarnation-1",
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		exitCode: null,
		startedAt: NOW - 3 * HOUR,
		summaryUpdatedAt: NOW - 30 * MINUTE,
		lastEffectiveActivityAt: NOW - 31 * MINUTE,
		lastHandoffAt: NOW - 30 * MINUTE,
		acceptance: { state: "accepted", pendingSinceAt: NOW - 3 * HOUR, belongsToCurrentIncarnation: true },
		startupPrompt: { state: "accepted", registeredAt: NOW - 3 * HOUR },
		reclaimedAt: null,
		reclaimedAfterIdle: overrides.reclaimedAt != null,
		endedSinceAt: null,
		automaticRecoveryPending: false,
		holdsQueuedMessagesAfterFailure: false,
		explicitlyStopped: false,
		parkedOnExecutionIds: null,
		progressEntries: [{ outcome: "completed", recordedAt: NOW - 31 * MINUTE }],
		observedModel: { state: "unknown", reason: "夹具没有给出" },
		observedReasoningEffort: { state: "unknown", reason: "夹具没有给出" },
		...overrides,
	};
}

/** 一张由编排方派出来、正在进行中的卡。 */
export function buildTask(overrides: Partial<ObservedTask> = {}): ObservedTask {
	return {
		workspaceId: WORKSPACE,
		taskId: "card1",
		taskCreatedAt: NOW - 4 * HOUR,
		column: "in_progress",
		agentId: "claude",
		creator: ORCHESTRATOR,
		requestedModel: null,
		requestedModelSource: "creation_record",
		agentExplicitlyRequested: false,
		requestedReasoningEffort: null,
		ownershipTransfer: "none",
		session: buildSession(),
		...overrides,
	};
}

export function buildDelivery(overrides: Partial<ObservedDelivery> = {}): ObservedDelivery {
	return {
		workspaceId: WORKSPACE,
		targetTaskId: "card1",
		targetConversationSessionId: "card1",
		source: "orch1-review",
		idempotencyKey: "orch1-review-1",
		contentDigest: "digest-a",
		status: "delivered_and_submit_confirmed",
		failureReason: null,
		failureDetail: null,
		possiblyDelivered: false,
		nativelyAccepted: false,
		lateConfirmed: false,
		possiblyHeldInRecipientInbox: false,
		createdAt: NOW - 40 * MINUTE,
		statusUpdatedAt: NOW - 40 * MINUTE,
		...overrides,
	};
}

export function buildExecution(overrides: Partial<ObservedCommandExecution> = {}): ObservedCommandExecution {
	return {
		workspaceId: WORKSPACE,
		taskId: "card1",
		executionId: "execution-1",
		finished: true,
		finishedAt: NOW - 3 * HOUR,
		resultDelivery: "native_accepted",
		parkOwned: true,
		...overrides,
	};
}

export function buildObservation(overrides: Partial<MonitoringObservation> = {}): MonitoringObservation {
	return {
		observedAt: NOW,
		instanceId: "instance-demo",
		projectPathByWorkspaceId: { [WORKSPACE]: "/srv/projects/demo" },
		tasks: [],
		deliveries: [],
		executions: [],
		pendingPublications: [],
		expectedModels: [],
		gaps: [],
		...overrides,
	};
}

export function buildFinding(overrides: Partial<RuleFinding> = {}): RuleFinding {
	return {
		ruleId: "demo_rule",
		mergeKey: "demo_rule:demo-workspace:card1",
		occurrenceKey: "occurrence-1",
		reportOnlyOncePerMergeKey: false,
		headline: "演示用的发现",
		category: "inform",
		confidence: "likely",
		workspaceId: WORKSPACE,
		taskId: "card1",
		taskCreatedAt: NOW - 4 * HOUR,
		conversationSessionId: "card1",
		earliestSignAt: NOW - 12 * MINUTE,
		evidence: [],
		suggestedNextStep: "看一眼。",
		suggestsNewTask: false,
		waitingOn: null,
		decision: null,
		facts: {},
		...overrides,
	};
}

/** 放在内存里的存储：循环测试不碰文件系统。 */
export interface InMemoryMonitoringStore extends DispatchedWorkMonitoringStore {
	items: PendingItem[];
	scorecard: MonitoringScorecard | null;
	heartbeat: MonitoringHeartbeat | null;
	events: Record<string, unknown>[];
	writeCounts: { items: number; scorecard: number; heartbeat: number };
	/** 设成某个写动作的名字，下一次那个写动作抛错（抛一次就复位）。 */
	failNextWrite: "items" | "scorecard" | "heartbeat" | "events" | null;
	/** 为 true 时条目文件每次都写不进去，直到改回 false。 */
	itemsWriteBroken: boolean;
	unreadableFileNotices: { file: string; preservedAs: string | null }[];
}

export function createInMemoryMonitoringStore(): InMemoryMonitoringStore {
	const failIfArmed = (write: NonNullable<InMemoryMonitoringStore["failNextWrite"]>): void => {
		if (store.failNextWrite === write) {
			store.failNextWrite = null;
			throw new Error(`自造的写盘失败：${write}`);
		}
		if (write === "items" && store.itemsWriteBroken) {
			throw new Error("自造的写盘失败：条目文件一直写不进去");
		}
	};
	const store: InMemoryMonitoringStore = {
		directory: "/in-memory/dispatched-work-monitoring",
		items: [],
		scorecard: null,
		heartbeat: null,
		events: [],
		writeCounts: { items: 0, scorecard: 0, heartbeat: 0 },
		failNextWrite: null,
		itemsWriteBroken: false,
		unreadableFileNotices: [],
		takeUnreadableFileNotices() {
			const notices = store.unreadableFileNotices;
			store.unreadableFileNotices = [];
			return notices;
		},
		async readPendingItems() {
			return structuredClone(store.items);
		},
		async writePendingItems(items) {
			failIfArmed("items");
			store.items = structuredClone([...items]);
			store.writeCounts.items += 1;
		},
		async appendEvents(events) {
			failIfArmed("events");
			store.events.push(...structuredClone([...events]));
		},
		async readScorecard(now) {
			return store.scorecard ? structuredClone(store.scorecard) : createEmptyScorecard(now);
		},
		async writeScorecard(scorecard) {
			failIfArmed("scorecard");
			store.scorecard = structuredClone(scorecard);
			store.writeCounts.scorecard += 1;
		},
		async readHeartbeat() {
			return store.heartbeat ? { ...store.heartbeat } : null;
		},
		async writeHeartbeat(heartbeat) {
			failIfArmed("heartbeat");
			store.heartbeat = { ...heartbeat };
			store.writeCounts.heartbeat += 1;
		},
		async pruneExpiredEventLogs() {},
	};
	return store;
}
