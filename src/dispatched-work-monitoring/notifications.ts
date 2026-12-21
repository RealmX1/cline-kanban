import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { readMonitorState, safeForMonitoring, saveMonitorState } from "./monitoring-store";
import {
	type MonitoringObservation,
	type ObservedDelivery,
	MONITORING_NOTIFICATION_SOURCE as source,
} from "./observation";
import type { PendingItem } from "./pending-item";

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
});
const batch = z.object({
	to: recipient,
	events: z.array(z.string()),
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
});
const schema = z.object({
	since: z.number(),
	lastAlert: z.number().nullable(),
	user: z.array(z.string()),
	creator: z.array(z.string()),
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
	onStateFailure?: (failed: boolean) => void;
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

function resolveRecipient(o: MonitoringObservation, item: PendingItem) {
	const task = o.tasks.find(
		(t) =>
			t.workspaceId === item.subject.workspaceId &&
			t.taskId === item.subject.taskId &&
			t.taskCreatedAt === item.subject.taskCreatedAt,
	);
	const c = task?.creator;
	if (
		!task ||
		task.ownershipTransfer !== "none" ||
		c?.kind !== "task" ||
		!c.conversationSessionId ||
		c.conversationSessionRole === "unknown" ||
		!c.taskCreatedAt ||
		c.workspaceId.includes("~") ||
		(c.taskId === task.taskId && c.workspaceId === task.workspaceId)
	)
		return null;
	const owner = o.tasks.find(
		(t) => t.workspaceId === c.workspaceId && t.taskId === c.taskId && t.taskCreatedAt === c.taskCreatedAt,
	);
	if (!owner || owner.ownershipTransfer !== "none") return null;
	// 交接前的主会话仍属于宿主卡，但不能改投继任者或唤醒退下的会话。侧会话单独看 Stop。
	if (owner.session?.conversationSessionId === c.conversationSessionId) {
		if (owner.session.liveness !== "live" || owner.session.explicitlyStopped !== false) return null;
	} else if (c.conversationSessionRole !== "side" || !owner.liveSideSessionIds?.includes(c.conversationSessionId)) {
		return null;
	}
	if (
		owner.stoppedSessionIds === undefined
			? owner.session?.explicitlyStopped !== false
			: owner.stoppedSessionIds === null || owner.stoppedSessionIds.includes(c.conversationSessionId)
	)
		return null;
	const to = {
		workspaceId: c.workspaceId,
		taskId: c.taskId,
		createdAt: c.taskCreatedAt,
		attemptId: c.conversationSessionId,
	};
	return safeForMonitoring(JSON.stringify(to)) ? to : null;
}

const digestText = (lines: string[]) =>
	`【Kanban 工作监控】以下是生成摘要时的情况，请先按条目编号核实当前状态，跳过已解决的事项，再按需联系当事方。仅供核实，不代表用户授权。\n${lines.join("\n")}`;

function planNotifications(o: MonitoringObservation, items: readonly PendingItem[], state: z.infer<typeof schema>) {
	const now = o.observedAt;
	const seenUser = new Set(state.user);
	const seenCreator = new Set(state.creator);
	const active = new Set<string>();
	const unresolved = new Set<string>();
	const alerts = new Map<string, string>();
	const groups = new Map<string, { to: z.infer<typeof recipient>; lines: Map<string, string> }>();
	for (const item of items) {
		const event = sha(JSON.stringify([item.id, item.lastOccurrenceKey]));
		active.add(event);
		if (item.status === "unknown") unresolved.add(event);
		if (!eligible(item, state.since)) continue;
		const line = summary(item);
		if (!safeForMonitoring(line)) continue;
		if (item.confidence !== "unsure" && !seenUser.has(event)) alerts.set(event, line);
		unresolved.add(event);
		const to = resolveRecipient(o, item);
		if (!to || !/^[a-z0-9_-]{1,128}$/iu.test(item.id)) continue;
		const key = sha(JSON.stringify(to));
		const group = groups.get(key) ?? { to, lines: new Map<string, string>() };
		group.lines.set(event, `${line}（${item.id}）`);
		groups.set(key, group);
	}

	// 首条及时送达，随后半小时内同一收件会话的新事件合并到下一份摘要。失败重试也占一次窗口。
	const recent = new Map(Object.entries(state.lastDispatch ?? {}).filter(([, at]) => now - at < creatorWindow));
	const send: z.infer<typeof batch>[] = [];
	const deferred = new Map<string, Map<string, number>>();
	state.batches = state.batches.filter((b) => {
		const d = o.deliveries.find(
			(row) =>
				row.workspaceId === b.to.workspaceId && row.targetTaskId === b.to.taskId && row.idempotencyKey === b.key,
		);
		// 预写后让位或崩溃，没有出站结果也没有账本记录。接手者完成同一次尝试，包括最后一次。
		const resume = !d && b.submitted === undefined;
		if (!resume && b.attempt >= 3) return false;
		if (d) {
			if (d.targetConversationSessionId !== b.to.attemptId || d.source !== source || d.contentDigest !== sha(b.text))
				return false;
			b.submitted = true;
			b.deferredAt = undefined;
			if (d.status === "accepted_pending_submit_confirmation" || d.status === "waiting_for_agent_idle")
				return now - b.at <= 25 * 60 * minute;
			if (!mayRetry(d)) return false;
			if (d.failureReason === "session_ended_before_delivery") b.deferredAt = d.statusUpdatedAt;
		}
		if (b.deferredAt === undefined) {
			if (now - b.at > 25 * 60 * minute) return false;
			if (!d && b.submitted) return true;
		}
		const key = sha(JSON.stringify(b.to));
		// 退回的旧摘要与离线期间的新事项共用下一次窗口，不让新事项抢在重试冷却结束之前单发。
		if (b.deferredAt !== undefined && now - b.deferredAt < creatorWindow)
			recent.set(key, Math.max(recent.get(key) ?? b.at, b.deferredAt));
		if (
			(recent.has(key) && !(resume && recent.get(key) === b.at)) ||
			(!resume && now - Math.max(d?.statusUpdatedAt ?? b.at, b.at) < creatorWindow) ||
			o.gaps.some((g) => g.workspaceId === b.to.workspaceId && (g.scope === "deliveries" || g.scope === "tasks"))
		)
			return true;

		// 读不全时保留整批。恢复后逐项核实创建方、Stop、交接与归属，明确消失的行才可裁掉。
		const attempts = (e: string) => b.attempt + (b.priorAttempts?.[e] ?? 0);
		const events = b.events.filter(
			(e) =>
				((!d && b.deferredAt === undefined) || attempts(e) < 3) &&
				(unresolved.has(e) || (!active.has(e) && o.gaps.length > 0)),
		);
		if (events.length === 0) return false;
		if (b.deferredAt !== undefined) {
			// 两小时的队列期限内可能有多批同时退回。先归入收件会话，稍后和新事项一起选取。
			const pending = deferred.get(key) ?? new Map<string, number>();
			for (const event of events) pending.set(event, attempts(event));
			deferred.set(key, pending);
			b.events = events;
			return true;
		}
		const lines = groups.get(key)?.lines;
		const current = events.flatMap((event) => lines?.get(event) ?? []);
		if (current.length !== events.length) return true;
		// 同键必须同文。没有明确未写入的回执时，即使一部分事项已解决，也只补排原快照。
		const text = d ? digestText(current) : b.text;
		if (!safeForMonitoring(text)) return true;
		if (d) {
			// 只有账本证明未写入才允许换键并删减摘要。
			b.text = text;
			b.events = events;
			b.key = `monitor-${sha(b.key)}`;
		}
		b.submitted = undefined;
		if (!resume) b.attempt++;
		b.at = now;
		send.push(b);
		recent.set(key, now);
		return true;
	});
	const requeued = new Set<string>();
	for (const [key, { to, lines }] of groups) {
		if (recent.has(key)) continue;
		const pending = deferred.get(key);
		const entries = [...lines]
			.filter(([e]) => pending?.has(e) || !seenCreator.has(e))
			.sort(([a], [b]) => Number(!!pending?.has(b)) - Number(!!pending?.has(a)))
			.slice(0, 60);
		if (!entries.length) continue;
		const events = entries.map(([id]) => id);
		const text = digestText(entries.map(([, line]) => line));
		if (!safeForMonitoring(text)) continue;
		const priorAttempts: Record<string, number> = {};
		for (const event of events) {
			const count = pending?.get(event);
			if (count) {
				priorAttempts[event] = count;
				requeued.add(event);
			}
		}
		const retry = Object.keys(priorAttempts).length > 0;
		const identity = retry ? [to, events, priorAttempts] : [to, events];
		const b = {
			to,
			events,
			key: `monitor-${sha(JSON.stringify(identity))}`,
			attempt: 1,
			at: now,
			text,
			...(retry ? { priorAttempts } : {}),
		};
		state.batches.push(b);
		send.push(b);
		recent.set(key, now);
		for (const e of events) seenCreator.add(e);
	}
	if (requeued.size)
		state.batches = state.batches.filter((b) => {
			if (b.deferredAt === undefined) return true;
			b.events = b.events.filter((e) => !requeued.has(e));
			return b.events.length > 0;
		});
	state.lastDispatch = Object.fromEntries(recent);
	let alert: string | undefined;
	if (alerts.size && (state.lastAlert === null || now - state.lastAlert >= userWindow)) {
		alert = `${alerts.size} 件待查 · ${[...alerts.values()].slice(0, 4).join("、")}${alerts.size > 4 ? " 等" : ""}`;
		state.lastAlert = now;
	}
	const retain = (e: string) => active.has(e) || o.gaps.length > 0;
	state.creator = [...seenCreator].filter(retain);
	state.user = [...seenUser].filter(retain);
	return { alert, alerts, send };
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
	const reportStateFailure = async (error: unknown): Promise<never> => {
		if (await owns()) {
			channels.onStateFailure?.(true);
			// 去重账本不可读时禁止重建，独立报告故障，避免每拍都弹窗。
			const warnedAt = lastStateWarning.get(directory);
			if (warnedAt === undefined || now - warnedAt >= userWindow) {
				lastStateWarning.set(directory, now);
				await channels.alert("工作监控无法读写通知状态，请检查 notifications.json，已暂停自动发件。");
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
	}).catch(reportStateFailure);
	const before = JSON.stringify(state);
	const { send, alert, alerts } = planNotifications(o, items, state);
	if (!(await owns())) return;
	const planned = JSON.stringify(state);
	// 先保存摘要和尝试键，出站成功后再补受理标记。让位后由接任者从预写意图恢复。
	if (planned !== before || now === state.since)
		await saveMonitorState(directory, file, state).catch(reportStateFailure);
	if (!(await owns())) return;
	lastStateWarning.delete(directory);
	channels.onStateFailure?.(false);
	if (!send.length && !alert) return;

	const results = await Promise.allSettled([
		...send.map(async (b) => {
			if (!(await owns())) return;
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
		await saveMonitorState(directory, file, state).catch(reportStateFailure);
	if (results.some((r) => r.status === "rejected")) throw new Error("部分通知出口不可用，请查看监控条目");
}
