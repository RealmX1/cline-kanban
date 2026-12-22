// 工作监控的显式监督订阅。
//
// 建卡来源（relation ledger）只记录来源，不授予接收监控摘要的资格。
// 只有在此处显式登记且仍有效的监督会话，才会在在线、未 Stop 且在作用域内时收到摘要。
// 约定模型（git config）、长期操作授权（standingAuthorization）和普通关联均不构成订阅。

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { readMonitorState, safeForMonitoring, saveMonitorState } from "./monitoring-store";
import type { MonitoringObservation, ObservedTask } from "./observation";

export const MONITORING_SUBSCRIPTIONS_FILE = "subscriptions.json";
export const MONITORING_SUBSCRIPTIONS_FORMAT_VERSION = 1;

const localWorkspaceIdSchema = z
	.string()
	.min(1)
	.refine((id) => !id.includes("~"), "监控订阅只支持本机项目，不接受跨实例限定 ID。");

export const monitoringNotificationRecipientSchema = z.object({
	workspaceId: localWorkspaceIdSchema,
	taskId: z.string().min(1),
	/** 监督方任务代次（createdAt）：同号任务被删重建后，旧订阅不会套到新卡上。 */
	taskCreatedAt: z.number().int().nonnegative(),
	/** 接收摘要的具体会话（主会话或某个侧会话），主侧严格隔离。 */
	conversationSessionId: z.string().min(1),
	conversationSessionRole: z.enum(["main", "side"]),
});
export type MonitoringNotificationRecipient = z.infer<typeof monitoringNotificationRecipientSchema>;

export const monitoringSupervisionScopeSchema = z.discriminatedUnion("kind", [
	z.object({
		/** 监督指定的一张本机任务卡（绑定任务代次）。 */
		kind: z.literal("task"),
		workspaceId: localWorkspaceIdSchema,
		taskId: z.string().min(1),
		taskCreatedAt: z.number().int().nonnegative(),
	}),
	z.object({
		/** 监督由指定本机任务创建的任务卡（绑定创建方任务代次，可选限定创建会话和目标项目）。 */
		kind: z.literal("created_by_task"),
		creatorWorkspaceId: localWorkspaceIdSchema,
		creatorTaskId: z.string().min(1),
		creatorTaskCreatedAt: z.number().int().nonnegative(),
		creatorConversationSessionId: z.string().min(1).optional(),
		targetWorkspaceId: localWorkspaceIdSchema.optional(),
	}),
]);
export type MonitoringSupervisionScope = z.infer<typeof monitoringSupervisionScopeSchema>;

export const monitoringSupervisionSubscriptionSchema = z.object({
	id: z.string().min(1),
	recipient: monitoringNotificationRecipientSchema,
	scope: monitoringSupervisionScopeSchema,
	/** 订阅生效时刻：仅推送在此之后新发现（detectedAt >= subscribedAt）的事项，避免重订时补发历史噪音。 */
	subscribedAt: z.number().int().nonnegative(),
	/** 可选说明，仅用于查询辨认用途（不进通知正文，且经过额度过滤）。 */
	note: z.string().max(200).nullable().default(null),
});
export type MonitoringSupervisionSubscription = z.infer<typeof monitoringSupervisionSubscriptionSchema>;

// 角色订阅没有监督卡或伪造的会话。只能订一张确切代次的本机任务，按当前有效任期领取。
export const roleSubscriptionSchema = monitoringSupervisionSubscriptionSchema.extend({
	recipient: z
		.object({
			role: z.literal("chief_of_staff"),
			instanceId: z.string().min(1),
			grantId: z.string().uuid(),
			listener: z.string().uuid(),
		})
		.strict(),
	scope: monitoringSupervisionScopeSchema.options[0],
});
export type RoleSubscription = z.infer<typeof roleSubscriptionSchema>;
export const monitoringSubscriptionsFileSchema = z.object({
	formatVersion: z.literal(MONITORING_SUBSCRIPTIONS_FORMAT_VERSION),
	subscriptions: z.array(monitoringSupervisionSubscriptionSchema),
});
export type MonitoringSubscriptionsFile = z.infer<typeof monitoringSubscriptionsFileSchema>;

export const batchEventTargetSchema = z.object({
	workspaceId: z.string().min(1),
	taskId: z.string().min(1),
	taskCreatedAt: z.number().int().nonnegative(),
	detectedAt: z.number().int().nonnegative(),
	creator: z
		.object({
			workspaceId: z.string().min(1),
			taskId: z.string().min(1),
			taskCreatedAt: z.number().int().nonnegative(),
			conversationSessionId: z.string().min(1).optional(),
		})
		.optional(),
});
export type BatchEventTarget = z.infer<typeof batchEventTargetSchema>;

export function createEmptyMonitoringSubscriptionsFile(): MonitoringSubscriptionsFile {
	return {
		formatVersion: MONITORING_SUBSCRIPTIONS_FORMAT_VERSION,
		subscriptions: [],
	};
}

export function createMonitoringSubscriptionId(): string {
	return `monitoring-sub-${randomUUID()}`;
}

export async function readMonitoringSubscriptions(directory: string): Promise<MonitoringSubscriptionsFile> {
	return await readMonitorState(
		directory,
		MONITORING_SUBSCRIPTIONS_FILE,
		monitoringSubscriptionsFileSchema,
		createEmptyMonitoringSubscriptionsFile(),
	);
}

export async function saveMonitoringSubscriptions(directory: string, doc: MonitoringSubscriptionsFile): Promise<void> {
	await saveMonitorState(directory, MONITORING_SUBSCRIPTIONS_FILE, doc);
}

export function monitoringRecipientIdentityKey(recipient: {
	workspaceId: string;
	taskId: string;
	createdAt?: number;
	taskCreatedAt?: number;
	attemptId?: string;
	conversationSessionId?: string;
	role?: "main" | "side";
	conversationSessionRole?: "main" | "side";
}): string {
	const createdAt = recipient.taskCreatedAt ?? recipient.createdAt ?? -1;
	const sessionId = recipient.conversationSessionId ?? recipient.attemptId ?? "";
	const role = recipient.conversationSessionRole ?? recipient.role ?? "";
	return createHash("sha256")
		.update(JSON.stringify([recipient.workspaceId, recipient.taskId, createdAt, sessionId, role]))
		.digest("hex");
}

export function sameMonitoringRecipient(
	a: MonitoringNotificationRecipient,
	b: MonitoringNotificationRecipient,
): boolean {
	return (
		a.workspaceId === b.workspaceId &&
		a.taskId === b.taskId &&
		a.taskCreatedAt === b.taskCreatedAt &&
		a.conversationSessionId === b.conversationSessionId &&
		a.conversationSessionRole === b.conversationSessionRole
	);
}

export function sameMonitoringSupervisionScope(a: MonitoringSupervisionScope, b: MonitoringSupervisionScope): boolean {
	if (a.kind !== b.kind) return false;
	if (a.kind === "task" && b.kind === "task") {
		return a.workspaceId === b.workspaceId && a.taskId === b.taskId && a.taskCreatedAt === b.taskCreatedAt;
	}
	if (a.kind === "created_by_task" && b.kind === "created_by_task") {
		return (
			a.creatorWorkspaceId === b.creatorWorkspaceId &&
			a.creatorTaskId === b.creatorTaskId &&
			a.creatorTaskCreatedAt === b.creatorTaskCreatedAt &&
			(a.creatorConversationSessionId ?? null) === (b.creatorConversationSessionId ?? null) &&
			(a.targetWorkspaceId ?? null) === (b.targetWorkspaceId ?? null)
		);
	}
	return false;
}

export function buildBatchEventTargetFromObservedTask(task: ObservedTask, detectedAt: number): BatchEventTarget {
	const creator =
		task.creator.kind === "task" &&
		!task.creator.originUnverified &&
		task.creator.taskCreatedAt !== null &&
		!task.creator.workspaceId.includes("~")
			? {
					workspaceId: task.creator.workspaceId,
					taskId: task.creator.taskId,
					taskCreatedAt: task.creator.taskCreatedAt,
					...(task.creator.conversationSessionId
						? { conversationSessionId: task.creator.conversationSessionId }
						: {}),
				}
			: undefined;
	return {
		workspaceId: task.workspaceId,
		taskId: task.taskId,
		taskCreatedAt: task.taskCreatedAt,
		detectedAt,
		...(creator ? { creator } : {}),
	};
}

export function doesSubscriptionAuthorizeTarget(
	sub: MonitoringSupervisionSubscription | RoleSubscription,
	target: BatchEventTarget,
): boolean {
	if (target.workspaceId.includes("~")) return false;
	if ("workspaceId" in sub.recipient) {
		if (sub.recipient.workspaceId.includes("~")) return false;
		// 监控绝不提醒当事卡自身，避免自环唤醒。
		if (sub.recipient.workspaceId === target.workspaceId && sub.recipient.taskId === target.taskId) return false;
	}
	// 只推送订阅生效之后新发现的事项，避免订阅或退订重订时一次补发历史噪音。
	if (target.detectedAt < sub.subscribedAt) return false;
	if (sub.scope.kind === "task") {
		return (
			sub.scope.workspaceId === target.workspaceId &&
			sub.scope.taskId === target.taskId &&
			sub.scope.taskCreatedAt === target.taskCreatedAt
		);
	}
	if (!target.creator) return false;
	if (
		target.creator.workspaceId !== sub.scope.creatorWorkspaceId ||
		target.creator.taskId !== sub.scope.creatorTaskId ||
		target.creator.taskCreatedAt !== sub.scope.creatorTaskCreatedAt
	) {
		return false;
	}
	if (
		sub.scope.creatorConversationSessionId !== undefined &&
		target.creator.conversationSessionId !== sub.scope.creatorConversationSessionId
	) {
		return false;
	}
	if (sub.scope.targetWorkspaceId !== undefined && target.workspaceId !== sub.scope.targetWorkspaceId) {
		return false;
	}
	return true;
}

export function isRecipientSessionEligibleInObservation(
	observation: MonitoringObservation,
	recipient: MonitoringNotificationRecipient,
): boolean {
	if (recipient.workspaceId.includes("~")) return false;
	const owner = observation.tasks.find(
		(task) =>
			task.workspaceId === recipient.workspaceId &&
			task.taskId === recipient.taskId &&
			task.taskCreatedAt === recipient.taskCreatedAt,
	);
	if (!owner || owner.ownershipTransfer !== "none") return false;
	if (recipient.conversationSessionRole === "main") {
		// 主会话交接后 conversationSessionId 改变，旧主会话和继任者都不会被隐式代收。
		if (
			owner.session?.conversationSessionId !== recipient.conversationSessionId ||
			owner.session.liveness !== "live" ||
			owner.session.explicitlyStopped !== false
		) {
			return false;
		}
	} else {
		// 侧会话必须由运行时确认为 live，主会话或其他侧会话不得代收。
		if (
			owner.session?.conversationSessionId === recipient.conversationSessionId ||
			!owner.liveSideSessionIds?.includes(recipient.conversationSessionId)
		) {
			return false;
		}
	}
	if (
		owner.stoppedSessionIds === undefined
			? owner.session?.explicitlyStopped !== false
			: owner.stoppedSessionIds === null || owner.stoppedSessionIds.includes(recipient.conversationSessionId)
	) {
		return false;
	}
	return safeForMonitoring(JSON.stringify(recipient));
}

export interface MonitoringSubscriptionFilter {
	recipientWorkspaceId?: string;
	recipientTaskId?: string;
	recipientConversationSessionId?: string;
	targetWorkspaceId?: string;
	targetTaskId?: string;
	scopeKind?: "task" | "created_by_task";
}

export function filterMonitoringSubscriptions(
	subscriptions: readonly MonitoringSupervisionSubscription[],
	filter: MonitoringSubscriptionFilter,
): MonitoringSupervisionSubscription[] {
	return subscriptions.filter((sub) => {
		if (filter.recipientWorkspaceId && sub.recipient.workspaceId !== filter.recipientWorkspaceId) return false;
		if (filter.recipientTaskId && sub.recipient.taskId !== filter.recipientTaskId) return false;
		if (
			filter.recipientConversationSessionId &&
			sub.recipient.conversationSessionId !== filter.recipientConversationSessionId
		)
			return false;
		if (filter.scopeKind && sub.scope.kind !== filter.scopeKind) return false;
		if (filter.targetWorkspaceId) {
			const matchesWorkspace =
				sub.scope.kind === "task"
					? sub.scope.workspaceId === filter.targetWorkspaceId
					: sub.scope.targetWorkspaceId === filter.targetWorkspaceId ||
						sub.scope.creatorWorkspaceId === filter.targetWorkspaceId;
			if (!matchesWorkspace) return false;
		}
		if (filter.targetTaskId) {
			const matchesTask =
				sub.scope.kind === "task"
					? sub.scope.taskId === filter.targetTaskId
					: sub.scope.creatorTaskId === filter.targetTaskId;
			if (!matchesTask) return false;
		}
		return true;
	});
}
