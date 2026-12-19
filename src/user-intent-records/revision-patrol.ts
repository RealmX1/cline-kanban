// 巡检：一条决定变了之后，找出还依赖旧版本的在途卡，通知它，并确认通知在对方会话里读得到。
// 读不到的、拦不住的、记录坏了的，都落成待处理条目让人看见。巡检不影响拦截：没通知到的卡照样被拦。
import { loadDecisionLedger } from "./decision-ledger";
import type { HostMessageDeliveryReport, HostTaskCard, HostWorkspace, UserIntentHostAccess } from "./host-access";
import { type PendingItem, type PendingItemObservation, reconcilePendingItems } from "./pending-items";
import { type RecordsStorage, readRecordLines, recordsPaths } from "./records-storage";
import {
	appendRevisionNotificationRecords,
	buildMissingNotifications,
	decideNotificationPatrolStep,
	formatRevisionNotificationMessage,
	type KanbanDeliveryOutcome,
	loadRevisionNotifications,
	type NotificationPatrolObservation,
	type NotificationState,
	notificationKeyOf,
	notificationMarkerOf,
	type RevisionNotification,
	type RevisionNotificationRecord,
} from "./revision-notifications";
import {
	findPendingDecisionChanges,
	loadTaskDecisionDependencies,
	type PendingDecisionChange,
} from "./task-decision-dependencies";
import { readGateMode } from "./tool-call-gate";
import { readUtteranceCoverage } from "./utterance-collector";
import { loadUtteranceIndex } from "./utterance-index";

export function toKanbanDeliveryOutcome(report: HostMessageDeliveryReport | null): KanbanDeliveryOutcome {
	// 看板没有这次发送的记录：消息没有登记进去，可以重发。
	return report ? report.outcome : "definitely_failed";
}

export type DependentCardStanding = "in_flight" | "done" | "not_on_board" | "on_other_device";

export interface PatrolledChange {
	change: PendingDecisionChange;
	cardStanding: DependentCardStanding;
	notification: { notificationId: string; state: NotificationState; detail: string; sendAttempts: number } | null;
}

export interface PatrolReport {
	changes: PatrolledChange[];
	openPendingItems: PendingItem[];
	gateMode: string;
	/** 巡检自己没查成的事。 */
	problems: string[];
}

export interface PatrolRequest {
	storage: RecordsStorage;
	host: UserIntentHostAccess;
	/** false 时只看不发（也不记待处理条目）。 */
	sendNotifications: boolean;
}

const AWAITING_READBACK_BECOMES_VISIBLE_AFTER_MS = 30 * 60_000;
const GATE_ERRORS_LOOKBACK_MS = 24 * 60 * 60_000;
const PATROL_MERGE_KEY_PREFIXES = [
	"revision-notification:",
	"dependent-card-on-other-device:",
	"gate-mode:",
	"gate-errors",
	"records-unreadable:",
	"utterance-collection-behind",
];

interface LocatedCard {
	card: HostTaskCard;
	workspace: HostWorkspace;
}

async function locateCards(host: UserIntentHostAccess, problems: string[]): Promise<Map<string, LocatedCard>> {
	const located = new Map<string, LocatedCard>();
	for (const workspace of await host.listWorkspaces()) {
		try {
			for (const card of await host.listTaskCards(workspace.workspaceId))
				located.set(`${card.taskId}@${card.taskCreatedAt}`, { card, workspace });
		} catch (error) {
			problems.push(
				`读不到项目 ${workspace.workspaceId} 的看板：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return located;
}

function standingOf(located: LocatedCard | undefined): DependentCardStanding {
	if (!located) return "not_on_board";
	if (located.card.columnId === "trash") return "done";
	return located.card.executionOnOtherDevice ? "on_other_device" : "in_flight";
}

/** 在这张卡的各个会话里找通知的标记。只看通知创建之后的用户消息：别的地方出现同样的字样不算读到。 */
async function findMarkerInRecipientSessions(
	host: UserIntentHostAccess,
	located: LocatedCard,
	notification: RevisionNotification,
): Promise<NotificationPatrolObservation["markerInRecipientSession"]> {
	const marker = notificationMarkerOf(notification.notificationId);
	const createdAtMs = Date.parse(notification.createdAt);
	const sessions = (await host.listSessions(located.workspace.workspaceId)).filter(
		(session) =>
			session.task?.taskId === located.card.taskId && session.task.taskCreatedAt === located.card.taskCreatedAt,
	);
	let readAny = false;
	for (const session of sessions) {
		if (!host.supportsAgent(session.agent)) continue;
		const stats = await host.statTranscript(session);
		if (!stats) continue;
		readAny = true;
		if (stats.modifiedAtMs < createdAtMs) continue;
		const read = await host.readTranscript(session);
		if (read.status !== "read" || !read.jsonlText.includes(marker)) continue;
		const parsed = host.parseTranscript(session.agent, read.jsonlText, session.transcriptPath ?? "");
		for (const input of parsed?.inputs ?? []) {
			if (input.kind !== "prompt" || !input.text.includes(marker)) continue;
			if (input.utteredAt && Date.parse(input.utteredAt) < createdAtMs) continue;
			return { found: true, messageLocator: `${session.agent}:${session.nativeSessionId}#${input.messageId}` };
		}
	}
	return readAny ? { found: false } : "unknown";
}

function describeTask(change: PendingDecisionChange): string {
	return `卡 ${change.task.taskId}`;
}

function changedToText(change: PendingDecisionChange): string {
	return change.change.kind === "superseded" ? `已被 ${change.change.currentReference} 取代` : "已被撤回";
}

export async function patrolDecisionRevisions(request: PatrolRequest): Promise<PatrolReport> {
	const { storage, host } = request;
	const problems: string[] = [];
	const device = await host.deviceLabel();
	const now = storage.now();
	const index = await loadUtteranceIndex(storage);
	const ledger = await loadDecisionLedger(storage, index.utterances);
	const dependencies = await loadTaskDecisionDependencies(storage);
	const located = await locateCards(host, problems);
	const allPending = findPendingDecisionChanges(ledger, dependencies.dependencies);
	const standingByChange = allPending.map((change) => ({
		change,
		located: located.get(`${change.task.taskId}@${change.task.taskCreatedAt}`),
	}));
	// 在途＝卡还在看板上、不在 Done 列。已经结束的卡不通知。
	const inFlight = standingByChange.filter(({ located: card }) => {
		const standing = standingOf(card);
		return standing === "in_flight" || standing === "on_other_device";
	});

	let notifications = await loadRevisionNotifications(storage);
	if (request.sendNotifications) {
		const created = buildMissingNotifications(
			inFlight.filter(({ located: card }) => standingOf(card) === "in_flight").map(({ change }) => change),
			notifications,
			now,
		);
		if (created.length > 0) {
			await appendRevisionNotificationRecords(storage, created);
			notifications = await loadRevisionNotifications(storage);
		}
	}
	const notificationByKey = new Map(
		notifications.map((notification) => [
			`${notification.task.taskId}@${notification.task.taskCreatedAt}:${notification.dependedReference}->${notification.changedTo}`,
			notification,
		]),
	);

	const changes: PatrolledChange[] = [];
	const observations: PendingItemObservation[] = [];
	const subjectOf = (change: PendingDecisionChange) => ({
		device,
		workspaceId: change.task.workspaceId,
		taskId: change.task.taskId,
		sessionId: null,
	});

	for (const { change, located: card } of standingByChange) {
		const cardStanding = standingOf(card);
		if (cardStanding === "done" || cardStanding === "not_on_board" || !card) {
			changes.push({ change, cardStanding, notification: null });
			continue;
		}
		if (cardStanding === "on_other_device") {
			changes.push({ change, cardStanding, notification: null });
			observations.push({
				mergeKey: `dependent-card-on-other-device:${notificationKeyOf(change)}`,
				summary: `${describeTask(change)} 依据的决定 ${change.dependedReference} ${changedToText(change)}，但这张卡的执行在别的设备上，本机拦不住它的提交和部署。`,
				category: "告知",
				subject: subjectOf(change),
				source: "原话与决定巡检：依赖旧版本的在途卡",
				evidence: `kanban user-intent decision show ${change.decisionId}`,
				confidence: "确定",
				observedAt: now.toISOString(),
				earliestSignAt: null,
				mitigation: "未处置",
				nextStep: "到那台设备上告诉这张卡，或把卡收回本机。",
				state: "未处理",
				waitingOn: null,
				decisionRequest: null,
			});
			continue;
		}
		const notification = notificationByKey.get(notificationKeyOf(change));
		if (!notification) {
			changes.push({ change, cardStanding, notification: null });
			continue;
		}
		let state = notification.state;
		let detail = notification.stateDetail;
		let sendAttempts = notification.sendAttempts.length;
		if (state !== "read_in_recipient_session") {
			const records: RevisionNotificationRecord[] = [];
			try {
				const lastAttempt = notification.sendAttempts.at(-1);
				const lastDelivery: { outcome: KanbanDeliveryOutcome; nativeAcceptance: string | null } | null = lastAttempt
					? await host
							.readProgramMessageDelivery({
								workspace: card.workspace,
								taskId: card.card.taskId,
								idempotencyKey: lastAttempt.idempotencyKey,
							})
							.then(
								(report) => ({
									outcome: toKanbanDeliveryOutcome(report),
									nativeAcceptance: report?.nativeAcceptance ?? null,
								}),
								() => ({ outcome: "unknown" as const, nativeAcceptance: null }),
							)
					: null;
				const observation: NotificationPatrolObservation = {
					markerInRecipientSession: await findMarkerInRecipientSessions(host, card, notification),
					lastDeliveryOutcome: lastDelivery?.outcome ?? null,
					nativeAcceptance: lastDelivery?.nativeAcceptance ?? null,
					// 没启动过的卡收不了消息；其余的交给看板判断。实测：用户停下的会话，看板把消息留在队列里，会话重新启动时送达。
					recipientCanReceiveNow: card.card.columnId !== "backlog",
				};
				const decision = decideNotificationPatrolStep(notification, observation);
				state = decision.state;
				detail = decision.detail;
				if (decision.action === "send" && request.sendNotifications) {
					// 键由通知编号和第几次决定：先发后记，发完没记上就退出的话，下次用同一个键再发，看板会认出是同一条。
					const idempotencyKey = `user-intent-${notification.notificationId}-${sendAttempts + 1}`;
					const current = ledger.decisions.find((decision_) => decision_.decisionId === change.decisionId);
					const currentVersion = current?.versions[current.currentVersion - 1];
					const sent = await host.sendProgramMessage({
						workspace: card.workspace,
						taskId: card.card.taskId,
						text: formatRevisionNotificationMessage(
							notification,
							currentVersion ? `${currentVersion.content}\n（这一版的状态：${currentVersion.status}）` : null,
						),
						idempotencyKey,
					});
					sendAttempts += 1;
					records.push({
						v: 1,
						recordType: "notification_send_attempted",
						notificationId: notification.notificationId,
						idempotencyKey,
						attemptedAt: storage.now().toISOString(),
						accepted: sent.outcome !== "definitely_failed",
						detail: sent.detail,
					});
				} else if (decision.action === "send") {
					state = notification.state;
					detail = "需要发送（这次只看不发）";
				}
				if (state !== notification.state || detail !== notification.stateDetail)
					records.push({
						v: 1,
						recordType: "notification_observed",
						notificationId: notification.notificationId,
						observedAt: storage.now().toISOString(),
						state,
						detail,
					});
			} catch (error) {
				state = "unknown";
				detail = `巡检出错：${error instanceof Error ? error.message : String(error)}`;
				problems.push(`${describeTask(change)} 的通知 ${notification.notificationId}：${detail}`);
			}
			if (request.sendNotifications && records.length > 0) await appendRevisionNotificationRecords(storage, records);
		}
		changes.push({
			change,
			cardStanding,
			notification: { notificationId: notification.notificationId, state, detail, sendAttempts },
		});

		const awaitingTooLong =
			state === "sent_awaiting_readback" &&
			now.getTime() - Date.parse(notification.createdAt) > AWAITING_READBACK_BECOMES_VISIBLE_AFTER_MS;
		if (state === "not_delivered" || state === "not_sent_recipient_absent" || state === "unknown" || awaitingTooLong)
			observations.push({
				mergeKey: `revision-notification:${notification.notificationId}`,
				summary: `${describeTask(change)} 依据的决定 ${change.dependedReference} ${changedToText(change)}，但改口的通知还没有在它的会话里读到（${detail}）。它的提交和部署仍会被拦。`,
				category: "告知",
				subject: subjectOf(change),
				source: "原话与决定巡检：通知回读",
				evidence: "kanban user-intent patrol",
				confidence: state === "unknown" || awaitingTooLong ? "拿不准" : "确定",
				observedAt: now.toISOString(),
				earliestSignAt: notification.createdAt,
				mitigation: sendAttempts > 0 ? `已发送 ${sendAttempts} 次` : "未处置",
				nextStep:
					state === "not_sent_recipient_absent"
						? "这张卡的会话不在；等它启动或恢复后再巡检一次，或直接到卡上告诉它。"
						: "到这张卡的会话里确认它看到了新的决定。",
				state: sendAttempts > 0 ? "已临时处置" : "未处理",
				waitingOn: null,
				decisionRequest: null,
			});
	}

	// 拦截本身的状况。
	const gateMode = await readGateMode(storage.rootDirectory).catch((error) => {
		problems.push(`读不出拦截开关：${error instanceof Error ? error.message : String(error)}`);
		return "block" as const;
	});
	const baseObservation = {
		category: "告知" as const,
		subject: { device, workspaceId: null, taskId: null, sessionId: null },
		confidence: "确定" as const,
		observedAt: now.toISOString(),
		earliestSignAt: null,
		mitigation: "未处置",
		state: "未处理" as const,
		waitingOn: null,
		decisionRequest: null,
	};
	if (gateMode !== "block")
		observations.push({
			...baseObservation,
			mergeKey: `gate-mode:${gateMode}`,
			summary:
				gateMode === "off"
					? "提交和部署前的拦截已关掉：依据过期的卡不会被拦，也不留记录。"
					: "提交和部署前的拦截处在「只记录」：依据过期的卡不会被拦。",
			source: "原话与决定巡检：拦截开关",
			evidence: "kanban user-intent gate status",
			nextStep: "确认是有意为之；要恢复就运行 kanban user-intent gate set block。",
		});
	const verdicts = await readRecordLines(recordsPaths.gateVerdicts(storage.rootDirectory));
	const recentErrors = verdicts.records.filter(
		(record) =>
			record.recordType === "gate_verdict" &&
			record.outcome === "error_allowed" &&
			typeof record.at === "string" &&
			now.getTime() - Date.parse(record.at) < GATE_ERRORS_LOOKBACK_MS,
	);
	if (recentErrors.length > 0) {
		const earliest = recentErrors.map((record) => String(record.at)).sort()[0] ?? null;
		observations.push({
			...baseObservation,
			mergeKey: "gate-errors",
			summary: "最近一天里，拦截判断出过错并因此放行了操作：这些操作没有被检查。",
			source: "原话与决定巡检：拦截出错放行",
			evidence: "kanban user-intent gate status",
			earliestSignAt: earliest,
			nextStep: "看出错原因；多半是记录文件或看板状态读不到。",
		});
	}
	const unreadable: [string, number][] = [
		["decision-changes", ledger.skippedChangeRecordCount],
		["task-decision-dependencies", dependencies.skippedRecordCount],
		["utterances", index.unreadableLineCount],
		["gate-verdicts", verdicts.unreadableLineCount],
	];
	for (const [name, count] of unreadable)
		if (count > 0)
			observations.push({
				...baseObservation,
				mergeKey: `records-unreadable:${name}`,
				summary: `记录文件 ${name} 里有读不懂的行，这些行没有被算进去。`,
				source: "原话与决定巡检：记录完整性",
				evidence: "kanban user-intent status",
				confidence: "确定",
				nextStep: "看文件里是哪几行；记录只追加，坏行不会被自动改。",
			});
	const coverage = await readUtteranceCoverage(storage);
	if (coverage.lastRun && !coverage.lastRun.caughtUp)
		observations.push({
			...baseObservation,
			mergeKey: "utterance-collection-behind",
			summary: "上一次收录原话没有追平：还有会话没看，查询结果可能不全。",
			source: "原话与决定巡检：收录进度",
			evidence: "kanban user-intent coverage",
			earliestSignAt: coverage.lastRun.finishedAt,
			nextStep: "再运行 kanban user-intent collect，一次看一段，直到显示追平。",
		});

	// 这次巡检有没查成的地方时，没再看到的条目不能当成问题消失了。
	const allItems = request.sendNotifications
		? await reconcilePendingItems(storage, observations, problems.length === 0 ? PATROL_MERGE_KEY_PREFIXES : [])
		: [];
	return { changes, openPendingItems: allItems.filter((item) => !item.closure), gateMode, problems };
}
