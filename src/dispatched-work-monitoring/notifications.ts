import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { readMonitorState, safeForMonitoring, saveMonitorState } from "./monitoring-store";
import {
	MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE,
	type MonitoringDeliveryAuthorizationVerdict,
	type MonitoringObservation,
	type ObservedDelivery,
	MONITORING_NOTIFICATION_SOURCE as source,
} from "./observation";
import type { PendingItem } from "./pending-item";
import {
	type BatchEventTarget,
	batchEventTargetSchema,
	buildBatchEventTargetFromObservedTask,
	doesSubscriptionAuthorizeTarget,
	isRecipientSessionEligibleInObservation,
	type MonitoringNotificationRecipient,
	type MonitoringSupervisionSubscription,
	monitoringRecipientIdentityKey,
	readMonitoringSubscriptions,
	sameMonitoringRecipient,
} from "./subscriptions";

const minute = 60_000;
const creatorWindow = 30 * minute;
const userWindow = 10 * minute;
const file = "notifications.json";
const lastStateWarning = new Map<string, number>();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const recipient = z.object({
	workspaceId: z.string(),
	taskId: z.string(),
	createdAt: z.number(),
	attemptId: z.string(),
	role: z.enum(["main", "side"]).optional(),
});
const batch = z.object({
	to: recipient,
	events: z.array(z.string()),
	// 每条事件对应的目标卡与发现时刻，供合批、重试、恢复与退订前拦截独立核对监督资格。
	eventTargets: z.record(z.string(), batchEventTargetSchema).optional(),
	key: z.string(),
	attempt: z.number().int().min(1).max(3),
	at: z.number(),
	text: z.string(),
	// 缺省是仅预写，尚无调用结果。true 表示已受理，false 表示调用报错且未知是否入账。
	submitted: z.boolean().optional(),
	// 只保留已经核对过的离线未写入回执，避免原会话恢复前账本回看窗口先到期。
	deferredAt: z.number().optional(),
	// 合并退回事项与新事项时，只继承各自已经用过的次数。
	priorAttempts: z.record(z.string(), z.number().int().min(1).max(2)).optional(),
	// 批内部分事件已被退订裁剪：再次投递前必须按剩余授权事件重建正文并换键，绝不复用旧正文。
	needsRebuild: z.boolean().optional(),
	// 明确记录本批是由订阅失效写前取消（而非人工取消），冷却期内裁掉退订项后仍可重建剩余授权项。
	cancelledBySubscriptionChange: z.boolean().optional(),
});
const schema = z.object({
	since: z.number(),
	lastAlert: z.number().nullable(),
	user: z.array(z.string()),
	creator: z.array(z.string()),
	// 按收件会话分别去重：多名监督方订阅同一任务时互不屏蔽，同一监督会话不重复接收同一事件。
	deliveredByRecipient: z.record(z.string(), z.array(z.string())).optional(),
	lastDispatch: z.record(z.string(), z.number()).optional(),
	batches: z.array(batch),
});
export type CreatorMessage = z.infer<typeof recipient> & {
	text: string;
	promptSha256: string;
	source: string;
	idempotencyKey: string;
	maxWaitForAgentIdleMs: number;
};
export type NotificationChannels = {
	owns?: () => Promise<boolean>;
	onStateFailure?: (failed: boolean, file?: string) => void;
	enqueue: (message: CreatorMessage) => Promise<void>;
	alert: (text: string) => Promise<void>;
};

export async function showSystemNotification(text: string) {
	if (!safeForMonitoring(text) || process.platform !== "darwin") throw new Error("无法显示通知");
	const run = promisify(execFile);
	await run("/bin/launchctl", ["print", `gui/${process.getuid?.()}`], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
	await run(
		"/usr/bin/osascript",
		["-e", 'on run argv\ndisplay notification (item 1 of argv) with title "Kanban 工作监控"\nend run', text],
		{ timeout: 5000 },
	);
}

// 只渲染固定文案，来源标签、转录、命令等不可信正文均不进别人的输入框。
function summary(item: PendingItem) {
	const rule = item.source.kind === "rule" ? item.source.ruleId : "patrol";
	const labels: Record<string, string> = {
		message_not_delivered: item.confidence === "certain" ? "消息未送达" : "消息投递待核实，请勿直接重发",
		first_input_not_accepted: "首轮输入未接受",
		model_or_effort_mismatch: "执行设置与约定不同",
		session_gone_while_in_progress:
			item.facts.variant === "reclaimed_while_waiting_for_user"
				? "会话已回收，卡仍在进行中"
				: item.facts.variant === "exited_while_waiting_for_user"
					? "会话已退出，卡仍在进行中"
					: "会话中断",
		shown_running_but_idle: "显示在跑但很久没活动",
		publication_pending: "发布仍在等待",
		deploy_follow_blocked: "自动部署暂停，缺少旧端兼容或隔离证据",
		monitor_self: "监控出现断档",
		monitor_coverage_gap: "监控读不全",
		monitor_storage: "监控状态文件无法读写",
		patrol_failure:
			item.facts.variant === "full"
				? "巡查观察窗已满"
				: String(item.facts.variant).startsWith("peer-")
					? "对端巡查材料不全"
					: "巡查连续失败",
		patrol: "请核查工作状态",
	};
	const label =
		rule === "patrol"
			? item.facts.variant === "watch_lost"
				? "承诺的等待可能无人承接"
				: item.facts.variant === "done"
					? "可能已完成，请核查"
					: "可能卡住，请核查"
			: (labels[rule] ?? "有待查事项");
	const id = item.subject.taskId;
	return (id && /^[a-z0-9_-]{1,64}$/iu.test(id) ? `${id} ` : "") + label;
}

function eligible(item: PendingItem, since: number) {
	if (item.status !== "open" || item.facts.source === source || item.facts.cause === "deployment_restart")
		return false;
	// 仍在持续的存储故障可能早于通知通道首次成功读盘。
	if (item.source.kind === "rule" && item.source.ruleId === "monitor_storage") return true;
	return (
		item.detectedAt >= since &&
		(item.earliestSignAt >= since ||
			item.source.kind === "patrol" ||
			item.source.ruleId === "patrol_failure" ||
			item.source.ruleId === "monitor_self" ||
			item.source.ruleId === "monitor_coverage_gap")
	);
}
function mayRetry(d: ObservedDelivery) {
	return (
		d.status === "delivery_failed" &&
		!!d.failureReason &&
		d.failureReason !== "cancelled_before_delivery" &&
		!d.possiblyDelivered &&
		!d.possiblyHeldInRecipientInbox &&
		!d.nativelyAccepted &&
		!d.lateConfirmed
	);
}

function isSubscriptionRevocationCancellationReceipt(d: ObservedDelivery): boolean {
	return (
		d.status === "delivery_failed" &&
		d.failureReason === "cancelled_before_delivery" &&
		d.failureDetail === MONITORING_UNSUBSCRIBED_CANCELLATION_FAILURE_NOTE &&
		!d.possiblyDelivered &&
		!d.possiblyHeldInRecipientInbox &&
		!d.nativelyAccepted &&
		!d.lateConfirmed
	);
}

function toMonitoringRecipient(r: z.infer<typeof recipient>): MonitoringNotificationRecipient | null {
	if (!r.role) return null;
	return {
		workspaceId: r.workspaceId,
		taskId: r.taskId,
		taskCreatedAt: r.createdAt,
		conversationSessionId: r.attemptId,
		conversationSessionRole: r.role,
	};
}

function isTargetAuthorizedForRecipient(
	recipientRecord: MonitoringNotificationRecipient,
	target: BatchEventTarget,
	subscriptions: readonly MonitoringSupervisionSubscription[],
): boolean {
	return subscriptions.some(
		(sub) => sameMonitoringRecipient(sub.recipient, recipientRecord) && doesSubscriptionAuthorizeTarget(sub, target),
	);
}

function isBatchStillAuthorizedBySubscriptions(
	b: z.infer<typeof batch>,
	subscriptions: readonly MonitoringSupervisionSubscription[],
): boolean {
	if (b.needsRebuild) return false;
	const recipientRecord = toMonitoringRecipient(b.to);
	if (!recipientRecord || b.events.length === 0) return false;
	return b.events.every((event) => {
		const target = b.eventTargets?.[event];
		return target !== undefined && isTargetAuthorizedForRecipient(recipientRecord, target, subscriptions);
	});
}

function resolveSubscribedRecipients(
	o: MonitoringObservation,
	item: PendingItem,
	subscriptions: readonly MonitoringSupervisionSubscription[],
): { recipients: z.infer<typeof recipient>[]; target: BatchEventTarget } | null {
	if (subscriptions.length === 0) return null;
	const task = o.tasks.find(
		(t) =>
			t.workspaceId === item.subject.workspaceId &&
			t.taskId === item.subject.taskId &&
			t.taskCreatedAt === item.subject.taskCreatedAt,
	);
	if (!task || task.ownershipTransfer !== "none") return null;
	const target = buildBatchEventTargetFromObservedTask(task, item.detectedAt);
	const recipientsByKey = new Map<string, z.infer<typeof recipient>>();
	for (const sub of subscriptions) {
		if (!doesSubscriptionAuthorizeTarget(sub, target)) continue;
		if (!isRecipientSessionEligibleInObservation(o, sub.recipient)) continue;
		const to: z.infer<typeof recipient> = {
			workspaceId: sub.recipient.workspaceId,
			taskId: sub.recipient.taskId,
			createdAt: sub.recipient.taskCreatedAt,
			attemptId: sub.recipient.conversationSessionId,
			role: sub.recipient.conversationSessionRole,
		};
		recipientsByKey.set(monitoringRecipientIdentityKey(to), to);
	}
	return { recipients: [...recipientsByKey.values()], target };
}

const digestText = (lines: string[]) =>
	`【Kanban 工作监控】以下是生成摘要时的情况，请先按条目编号核实当前状态，跳过已解决的事项，再按需联系当事方。仅供核实，不代表用户授权。\n${lines.join("\n")}`;

function planNotifications(
	o: MonitoringObservation,
	items: readonly PendingItem[],
	state: z.infer<typeof schema>,
	subscriptions: readonly MonitoringSupervisionSubscription[] | null,
) {
	const now = o.observedAt;
	const seenUser = new Set(state.user);
	const deliveredByRecipient = new Map<string, Set<string>>(
		Object.entries(state.deliveredByRecipient ?? {}).map(([key, events]) => [key, new Set(events)]),
	);
	const active = new Set<string>();
	const unresolved = new Set<string>();
	const alerts = new Map<string, string>();
	const maintenanceAlerts = new Map<string, string>();
	const targetsByEvent = new Map<string, BatchEventTarget>();
	const groups = new Map<
		string,
		{ to: z.infer<typeof recipient>; lines: Map<string, string>; targets: Map<string, BatchEventTarget> }
	>();
	for (const item of items) {
		const maintenance = item.source.kind === "rule" && item.source.ruleId === "main_dependency_blocked";
		const event = sha(
			JSON.stringify(
				maintenance
					? [item.id, item.lastOccurrenceKey, item.reopenedGeneration]
					: [item.id, item.lastOccurrenceKey],
			),
		);
		active.add(event);
		if (item.status === "unknown") unresolved.add(event);
		const observedTask = o.tasks.find(
			(t) =>
				t.workspaceId === item.subject.workspaceId &&
				t.taskId === item.subject.taskId &&
				t.taskCreatedAt === item.subject.taskCreatedAt,
		);
		if (observedTask) {
			targetsByEvent.set(event, buildBatchEventTargetFromObservedTask(observedTask, item.detectedAt));
		}
		// 环境问题逐项发送，避免并入四条摘要后丢失补救命令。仅进系统通知，不投递给 Agent。
		if (maintenance) {
			if (item.status === "open" && item.lastObservedAt === now && !seenUser.has(event)) {
				const line = `${item.headline}。先核对主仓，再执行 ${item.evidence[0]?.locator}`;
				const fallback = `${item.facts.subject === "train" ? "列车环境阻塞" : `${item.facts.subject === "root" ? "主仓" : "web-ui"} 依赖不一致，影响测试和构建`}，详见待查事项。核对后执行 ${item.evidence[0]?.locator}`;
				const text = safeForMonitoring(line) ? line : fallback;
				if (safeForMonitoring(text)) maintenanceAlerts.set(event, text);
			}
			continue;
		}
		// 兼容证明缺口只提醒本拍仍确认的阻塞，避免消警宽限期补发已过期的通知。
		if (item.source.kind === "rule" && item.source.ruleId === "deploy_follow_blocked") {
			if (item.status !== "open" || item.lastObservedAt !== o.observedAt) continue;
		} else if (!eligible(item, state.since)) continue;
		const line = summary(item);
		if (!safeForMonitoring(line)) continue;
		if (item.confidence !== "unsure" && !seenUser.has(event)) alerts.set(event, line);
		unresolved.add(event);
		if (subscriptions === null || !/^[a-z0-9_-]{1,128}$/iu.test(item.id)) continue;
		const resolved = resolveSubscribedRecipients(o, item, subscriptions);
		if (!resolved || resolved.recipients.length === 0) continue;
		for (const to of resolved.recipients) {
			const key = monitoringRecipientIdentityKey(to);
			const group = groups.get(key) ?? {
				to,
				lines: new Map<string, string>(),
				targets: new Map<string, BatchEventTarget>(),
			};
			group.lines.set(event, `${line}（${item.id}）`);
			group.targets.set(event, resolved.target);
			groups.set(key, group);
		}
	}

	const send: z.infer<typeof batch>[] = [];
	const retain = (e: string) => active.has(e) || o.gaps.length > 0;
	// 订阅文件损坏时只暂停 Agent 投递并保留现有批次状态（不误删），用户侧系统通知照常规划与发送。
	if (subscriptions !== null) {
		const hasCreationOriginGap = (workspaceId: string) =>
			o.gaps.some((g) => g.scope === "creation_origins" && g.workspaceId === workspaceId);
		const resolveBatchEventTarget = (
			existing: Record<string, BatchEventTarget> | undefined,
			event: string,
		): BatchEventTarget | undefined => {
			const fresh = targetsByEvent.get(event);
			const stored = existing?.[event];
			if (fresh && !fresh.creator && stored?.creator && hasCreationOriginGap(fresh.workspaceId)) {
				// 关系账本短暂不可读时保留批次里已核实的创建来源，避免把临时缺口误判成订阅失效。
				return { ...fresh, creator: stored.creator };
			}
			return fresh ?? stored;
		};
		const pruneBatchTargets = (
			existing: Record<string, BatchEventTarget> | undefined,
			keptEvents: readonly string[],
		): Record<string, BatchEventTarget> | undefined => {
			const next: Record<string, BatchEventTarget> = {};
			for (const event of keptEvents) {
				const target = resolveBatchEventTarget(existing, event);
				if (target) next[event] = target;
			}
			return Object.keys(next).length > 0 ? next : undefined;
		};

		// 首条及时送达，随后半小时内同一收件会话的新事件合并到下一份摘要。失败重试也占一次窗口。
		const recent = new Map(Object.entries(state.lastDispatch ?? {}).filter(([, at]) => now - at < creatorWindow));
		const deferred = new Map<string, Map<string, { attempts: number; target: BatchEventTarget }>>();
		state.batches = state.batches.filter((b) => {
			const recipientRecord = toMonitoringRecipient(b.to);
			// 升级前遗留的旧批次不含显式订阅身份与目标元数据，直接丢弃，不向未订阅会话重试。
			if (!recipientRecord) return false;
			const key = monitoringRecipientIdentityKey(b.to);
			const authorizedEvents = b.events.filter((event) => {
				const target = resolveBatchEventTarget(b.eventTargets, event);
				if (!target) return false;
				if (isTargetAuthorizedForRecipient(recipientRecord, target, subscriptions)) return true;
				// 仅在 creation_origins 读不全且该收件方存在 created_by_task 订阅时暂缓裁剪，防止瞬时缺口误删。
				if (
					!target.creator &&
					hasCreationOriginGap(target.workspaceId) &&
					subscriptions.some(
						(sub) =>
							sameMonitoringRecipient(sub.recipient, recipientRecord) &&
							sub.scope.kind === "created_by_task" &&
							target.detectedAt >= sub.subscribedAt,
					)
				) {
					return true;
				}
				return false;
			});
			const droppedUnauthorized = authorizedEvents.length < b.events.length;
			// 整批已退订或失去资格：立刻从状态移除（排队中的条目前置拦截亦按此判失效，重订也不会补发）。
			if (authorizedEvents.length === 0) return false;

			const d = o.deliveries.find(
				(row) =>
					row.workspaceId === b.to.workspaceId && row.targetTaskId === b.to.taskId && row.idempotencyKey === b.key,
			);
			// 预写后让位或崩溃，没有出站结果也没有账本记录。接手者完成同一次尝试，包括最后一次。
			const resume = !d && b.submitted === undefined;
			if (d) {
				if (
					d.targetConversationSessionId !== b.to.attemptId ||
					d.source !== source ||
					d.contentDigest !== sha(b.text)
				)
					return false;
				b.submitted = true;
				b.deferredAt = undefined;
				if (d.status === "accepted_pending_submit_confirmation" || d.status === "waiting_for_agent_idle") {
					// 排队期间不要提前裁掉 b.events，确保投递前资格核验仍能看到包含已退订事件的整批并拦下。
					return now - b.at <= 25 * 60 * minute;
				}
				if (isSubscriptionRevocationCancellationReceipt(d)) {
					b.cancelledBySubscriptionChange = true;
					b.needsRebuild = true;
				}
				const cancelledBySubChange = Boolean(b.cancelledBySubscriptionChange);
				if (!mayRetry(d) && !cancelledBySubChange) return false;
				if (!cancelledBySubChange && b.attempt >= 3) return false;
				if (d.failureReason === "session_ended_before_delivery") b.deferredAt = d.statusUpdatedAt;
			} else if (!resume && b.attempt >= 3) {
				// 第 3 次尝试已提交但账本暂时缺读或在途：保留至 25 小时窗口内，防止写前核对找不到批次而误取消。
				if (b.submitted === true && now - b.at <= 25 * 60 * minute) {
					return true;
				}
				return false;
			}

			// 若尚未入账且同批中已有部分事件被退订，绝不能按原正文补发：
			// - submitted === false（出站抛错、是否入账不明）：保守放弃，避免重复不确定项或发出已退订项；
			// - submitted === undefined（预写让位）：仅在无投递缺口时以剩余授权项重建正文。
			if (!d && (droppedUnauthorized || b.needsRebuild)) {
				if (b.submitted === false) return false;
				if (
					o.gaps.some(
						(g) => g.workspaceId === b.to.workspaceId && (g.scope === "deliveries" || g.scope === "tasks"),
					)
				)
					return true;
			}

			if (b.deferredAt === undefined) {
				if (now - b.at > 25 * 60 * minute) return false;
				if (!d && b.submitted) return true;
			}
			// 退回的旧摘要与离线期间的新事项共用下一次窗口，不让新事项抢在重试冷却结束之前单发。
			if (b.deferredAt !== undefined && now - b.deferredAt < creatorWindow)
				recent.set(key, Math.max(recent.get(key) ?? b.at, b.deferredAt));
			if (
				(recent.has(key) && !(resume && recent.get(key) === b.at)) ||
				(!resume && now - Math.max(d?.statusUpdatedAt ?? b.at, b.at) < creatorWindow) ||
				o.gaps.some((g) => g.workspaceId === b.to.workspaceId && (g.scope === "deliveries" || g.scope === "tasks"))
			) {
				// 即便仍在冷却窗内，也要立刻清掉已退订事件并标明 needsRebuild，防止旧正文复用或重订复活。
				if (droppedUnauthorized && (b.deferredAt !== undefined || d || resume)) {
					b.events = authorizedEvents;
					b.eventTargets = pruneBatchTargets(b.eventTargets, authorizedEvents);
					b.needsRebuild = true;
				}
				return true;
			}

			// 读不全时保留整批。恢复后逐项核实监督资格、Stop、交接与归属，明确消失或退订的行才裁掉。
			const attempts = (e: string) => b.attempt + (b.priorAttempts?.[e] ?? 0);
			const cancelledBySubChange = Boolean(b.cancelledBySubscriptionChange);
			const events = authorizedEvents.filter(
				(e) =>
					((!d && b.deferredAt === undefined) || cancelledBySubChange || attempts(e) < 3) &&
					(unresolved.has(e) || (!active.has(e) && o.gaps.length > 0)),
			);
			if (events.length === 0) return false;
			if (b.deferredAt !== undefined) {
				// 两小时的队列期限内可能有多批同时退回。先归入收件会话，稍后和新事项一起选取。
				const pending = deferred.get(key) ?? new Map<string, { attempts: number; target: BatchEventTarget }>();
				for (const event of events) {
					const target = resolveBatchEventTarget(b.eventTargets, event);
					if (target) pending.set(event, { attempts: attempts(event), target });
				}
				if (pending.size > 0) deferred.set(key, pending);
				b.events = events;
				b.eventTargets = pruneBatchTargets(b.eventTargets, events);
				if (droppedUnauthorized) b.needsRebuild = true;
				return true;
			}
			const lines = groups.get(key)?.lines;
			const current = events.flatMap((event) => lines?.get(event) ?? []);
			if (current.length !== events.length) {
				if (droppedUnauthorized) {
					b.events = events;
					b.eventTargets = pruneBatchTargets(b.eventTargets, events);
					b.needsRebuild = true;
				}
				return true;
			}
			// 同键必须同文。没有明确未写入的回执且未发生退订裁剪时，即使一部分事项已解决，也只补排原快照。
			const rebuild = Boolean(d) || droppedUnauthorized || Boolean(b.needsRebuild);
			const text = rebuild ? digestText(current) : b.text;
			if (!safeForMonitoring(text)) return true;
			if (rebuild) {
				// 只有账本证明未写入或预写恢复时退订裁剪，才允许换键并删减摘要。
				b.text = text;
				b.events = events;
				b.eventTargets = pruneBatchTargets(b.eventTargets, events);
				b.key = `monitor-${sha(b.key)}`;
				b.needsRebuild = undefined;
				b.cancelledBySubscriptionChange = undefined;
			}
			b.submitted = undefined;
			if (!resume && !cancelledBySubChange) b.attempt++;
			b.at = now;
			send.push(b);
			recent.set(key, now);
			return true;
		});
		const requeuedByRecipient = new Map<string, Set<string>>();
		for (const [key, { to, lines, targets }] of groups) {
			if (recent.has(key)) continue;
			const pending = deferred.get(key);
			const seenForRecipient = deliveredByRecipient.get(key) ?? new Set<string>();
			const entries = [...lines]
				.filter(([e]) => pending?.has(e) || !seenForRecipient.has(e))
				.sort(([a], [b]) => Number(!!pending?.has(b)) - Number(!!pending?.has(a)))
				.slice(0, 60);
			if (!entries.length) continue;
			const events = entries.map(([id]) => id);
			const text = digestText(entries.map(([, line]) => line));
			if (!safeForMonitoring(text)) continue;
			const priorAttempts: Record<string, number> = {};
			const eventTargets: Record<string, BatchEventTarget> = {};
			const requeued = requeuedByRecipient.get(key) ?? new Set<string>();
			for (const event of events) {
				const target = targets.get(event) ?? pending?.get(event)?.target;
				if (target) eventTargets[event] = target;
				const count = pending?.get(event)?.attempts;
				if (count) {
					priorAttempts[event] = count;
					requeued.add(event);
				}
			}
			if (requeued.size > 0) requeuedByRecipient.set(key, requeued);
			const retry = Object.keys(priorAttempts).length > 0;
			const identity = retry ? [to, events, priorAttempts] : [to, events];
			const b: z.infer<typeof batch> = {
				to,
				events,
				eventTargets,
				key: `monitor-${sha(JSON.stringify(identity))}`,
				attempt: 1,
				at: now,
				text,
				...(retry ? { priorAttempts } : {}),
			};
			state.batches.push(b);
			send.push(b);
			recent.set(key, now);
			for (const e of events) seenForRecipient.add(e);
			deliveredByRecipient.set(key, seenForRecipient);
		}
		if (requeuedByRecipient.size > 0)
			state.batches = state.batches.filter((b) => {
				if (b.deferredAt === undefined) return true;
				const requeued = requeuedByRecipient.get(monitoringRecipientIdentityKey(b.to));
				if (!requeued || requeued.size === 0) return true;
				b.events = b.events.filter((e) => !requeued.has(e));
				b.eventTargets = pruneBatchTargets(b.eventTargets, b.events);
				return b.events.length > 0;
			});
		state.lastDispatch = Object.fromEntries(recent);
		state.creator = state.creator.filter(retain);
		const prunedDelivered: Record<string, string[]> = {};
		for (const [key, events] of deliveredByRecipient) {
			const kept = [...events].filter(retain);
			if (kept.length > 0) prunedDelivered[key] = kept;
		}
		state.deliveredByRecipient = prunedDelivered;
	}

	let alert: string | undefined;
	if (alerts.size && (state.lastAlert === null || now - state.lastAlert >= userWindow)) {
		alert = `${alerts.size} 件待查 · ${[...alerts.values()].slice(0, 4).join("、")}${alerts.size > 4 ? " 等" : ""}`;
		state.lastAlert = now;
	}
	state.user = [...seenUser].filter(retain);
	return { alert, alerts, send, maintenanceAlerts };
}

export type MonitoringBatchAuthorizationCheck =
	| { status: "authorized"; recipient: MonitoringNotificationRecipient }
	| { status: "unauthorized" }
	| { status: "indeterminate" };

/** 供排队投递调度器在写入代理终端前复核：区分明确授权、明确退订失效、以及状态暂时不可读。 */
export async function checkMonitoringBatchAuthorizationBySubscriptions(
	directory: string,
	input: { workspaceId: string; conversationSessionId: string; idempotencyKey: string },
): Promise<MonitoringBatchAuthorizationCheck> {
	let subscriptionsDoc: Awaited<ReturnType<typeof readMonitoringSubscriptions>>;
	let state: z.infer<typeof schema>;
	try {
		[subscriptionsDoc, state] = await Promise.all([
			readMonitoringSubscriptions(directory),
			readMonitorState(directory, file, schema, {
				since: 0,
				lastAlert: null,
				user: [],
				creator: [],
				batches: [],
			}),
		]);
	} catch {
		return { status: "indeterminate" };
	}
	const matched = state.batches.find(
		(b) =>
			b.to.workspaceId === input.workspaceId &&
			b.to.attemptId === input.conversationSessionId &&
			b.key === input.idempotencyKey,
	);
	if (!matched) return { status: "unauthorized" };
	const recipientRecord = toMonitoringRecipient(matched.to);
	if (!recipientRecord || !isBatchStillAuthorizedBySubscriptions(matched, subscriptionsDoc.subscriptions)) {
		return { status: "unauthorized" };
	}
	return { status: "authorized", recipient: recipientRecord };
}

export async function isMonitoringBatchAuthorizedBySubscriptions(
	directory: string,
	input: { workspaceId: string; conversationSessionId: string; idempotencyKey: string },
): Promise<MonitoringDeliveryAuthorizationVerdict> {
	return (await checkMonitoringBatchAuthorizationBySubscriptions(directory, input)).status;
}

export async function deliverNotifications(
	directory: string,
	o: MonitoringObservation,
	items: readonly PendingItem[],
	channels: NotificationChannels,
) {
	const owns = channels.owns ?? (async () => true);
	const now = o.observedAt;
	if (!(await owns())) return;
	const reportStateFailure = async (error: unknown, warningMessage: string, failedFile: string): Promise<never> => {
		if (await owns()) {
			if (failedFile === file) {
				channels.onStateFailure?.(true);
			} else {
				channels.onStateFailure?.(true, failedFile);
			}
			// 去重账本或订阅文件不可读时禁止重建，独立报告故障，避免每拍都弹窗。
			const warnedAt = lastStateWarning.get(directory);
			if (warnedAt === undefined || now - warnedAt >= userWindow) {
				lastStateWarning.set(directory, now);
				await channels.alert(warningMessage);
			}
		}
		throw error;
	};
	const state = await readMonitorState(directory, file, schema, {
		since: now,
		lastAlert: null,
		user: [],
		creator: [],
		batches: [],
	}).catch((error) =>
		reportStateFailure(error, "工作监控无法读写通知状态，请检查 notifications.json，已暂停自动发件。", file),
	);

	let subscriptions: readonly MonitoringSupervisionSubscription[] | null = null;
	let subscriptionsReadError: unknown = null;
	try {
		subscriptions = (await readMonitoringSubscriptions(directory)).subscriptions;
	} catch (error) {
		subscriptionsReadError = error;
	}

	const before = JSON.stringify(state);
	const { send, alert, alerts, maintenanceAlerts } = planNotifications(o, items, state, subscriptions);
	if (!(await owns())) return;
	const planned = JSON.stringify(state);
	// 先保存摘要和尝试键，出站成功后再补受理标记。让位后由接任者从预写意图恢复。
	if (planned !== before || now === state.since)
		await saveMonitorState(directory, file, state).catch((error) =>
			reportStateFailure(error, "工作监控无法读写通知状态，请检查 notifications.json，已暂停自动发件。", file),
		);
	if (!(await owns())) return;

	const results = await Promise.allSettled([
		...Array.from(maintenanceAlerts, async ([event, line]) => {
			if (!(await owns())) return;
			await channels.alert(line);
			state.user.push(event);
		}),
		...send.map(async (b) => {
			if (!(await owns())) return;
			// 入队前再核对一次最新订阅，堵住规划与出站之间的异步退订竞态。
			let latestSubscriptions: Awaited<ReturnType<typeof readMonitoringSubscriptions>>;
			try {
				latestSubscriptions = await readMonitoringSubscriptions(directory);
			} catch (error) {
				subscriptionsReadError = subscriptionsReadError ?? error;
				return;
			}
			if (!isBatchStillAuthorizedBySubscriptions(b, latestSubscriptions.subscriptions)) {
				const recipientRecord = toMonitoringRecipient(b.to);
				const key = monitoringRecipientIdentityKey(b.to);
				state.batches = state.batches.filter((candidate) => candidate.key !== b.key);
				// 回滚仍保持订阅的事件的去重标记与本次窗口占用，避免竞争取消整批后漏发仍有效事项。
				if (recipientRecord && state.deliveredByRecipient?.[key]) {
					const stillAuthorized = new Set(
						b.events.filter((event) => {
							const target = b.eventTargets?.[event];
							return (
								target !== undefined &&
								isTargetAuthorizedForRecipient(recipientRecord, target, latestSubscriptions.subscriptions)
							);
						}),
					);
					if (stillAuthorized.size > 0) {
						state.deliveredByRecipient[key] = state.deliveredByRecipient[key].filter(
							(event) => !stillAuthorized.has(event),
						);
						if (state.deliveredByRecipient[key].length === 0) delete state.deliveredByRecipient[key];
						if (state.lastDispatch?.[key] === now) delete state.lastDispatch[key];
					}
				}
				return;
			}
			b.submitted = false;
			await channels.enqueue({
				...b.to,
				source,
				text: b.text,
				promptSha256: sha(b.text),
				idempotencyKey: b.key,
				maxWaitForAgentIdleMs: 2 * 60 * minute,
			});
			b.submitted = true;
		}),
		(async () => {
			if (!alert || !safeForMonitoring(alert) || !(await owns())) return;
			await channels.alert(alert);
			state.user.push(...alerts.keys());
		})(),
	]);
	if (planned !== JSON.stringify(state) && (await owns()))
		await saveMonitorState(directory, file, state).catch((error) =>
			reportStateFailure(error, "工作监控无法读写通知状态，请检查 notifications.json，已暂停自动发件。", file),
		);
	if (subscriptionsReadError !== null) {
		await reportStateFailure(
			subscriptionsReadError,
			"工作监控无法读取监督订阅文件，请检查 subscriptions.json，已暂停向 Agent 自动发件。",
			"subscriptions.json",
		);
	}
	if (await owns()) {
		lastStateWarning.delete(directory);
		channels.onStateFailure?.(false);
	}
	if (results.some((r) => r.status === "rejected")) throw new Error("部分通知出口不可用，请查看监控条目");
}
