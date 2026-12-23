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
	notificationRecordSchema,
	projectRevisionNotifications,
	type RevisionNotification,
	type RevisionNotificationRecord,
} from "./revision-notifications";
import {
	type DependentTask,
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
	/** 隔离的局部巡检只负责指定委托，不结清或代投其余卡的观察。 */
	targets?: readonly { workspaceId: string; taskId: string; taskCreatedAt: number }[];
}

const AWAITING_READBACK_BECOMES_VISIBLE_AFTER_MS = 30 * 60_000;
const GATE_ERRORS_LOOKBACK_MS = 24 * 60 * 60_000;
const PATROL_MERGE_KEY_PREFIXES = [
	"revision-notification:",
	"dependent-card-on-other-device:",
	"gate-mode:",
	"gate-errors",
	"gate-unknown-state-blocks",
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

/**
 * 问答三用：登记过依据的卡此刻各在什么状态，对着看板现查。
 * 有项目的看板读不到时，查不到的卡写「未知」，不猜它是不是已经不在了。
 */
export async function resolveDependentCardStandings(
	host: UserIntentHostAccess,
	tasks: readonly Pick<DependentTask, "taskId" | "taskCreatedAt">[],
): Promise<(DependentCardStanding | "unknown")[]> {
	const problems: string[] = [];
	let located: Map<string, LocatedCard>;
	try {
		located = await locateCards(host, problems);
	} catch {
		return tasks.map(() => "unknown");
	}
	return tasks.map((task) => {
		const card = located.get(`${task.taskId}@${task.taskCreatedAt}`);
		return !card && problems.length > 0 ? "unknown" : standingOf(card);
	});
}

// 文件系统的修改时间可能只精确到秒，通知又常在创建的同一秒内写进对方转录；留一点余量。
const TRANSCRIPT_MODIFIED_TIME_TOLERANCE_MS = 2_000;

interface RecipientSessionsObservation {
	marker: NotificationPatrolObservation["markerInRecipientSession"];
	/**
	 * 通知发给卡的主会话。主会话的转录最近一次改动的时间；读不到时为 null。
	 * 侧会话有动静不算：主会话不在的时候，侧会话再活跃通知也到不了。
	 */
	latestMainSessionTranscriptModifiedAtMs: number | null;
}

/**
 * 在这张卡的各个会话里找通知的标记。标记带着通知的唯一编号，只在用户消息里找：
 * agent 自己提到这个编号不算读到。对话被搬到另一份转录里时跟过去找。
 */
async function observeRecipientSessions(
	host: UserIntentHostAccess,
	located: LocatedCard,
	notification: RevisionNotification,
): Promise<RecipientSessionsObservation> {
	const marker = notificationMarkerOf(notification.notificationId);
	const createdAtMs = Date.parse(notification.createdAt);
	const sessions = (await host.listSessions(located.workspace.workspaceId)).filter(
		(session) =>
			session.task?.taskId === located.card.taskId && session.task.taskCreatedAt === located.card.taskCreatedAt,
	);
	let latestMainSessionTranscriptModifiedAtMs: number | null = null;
	// 有没有哪份该看的转录没看成（读不到、解析不了）：这时不能说「没找到」，只能说不知道。
	let couldNotLookSomewhere = false;
	let lookedSomewhere = false;
	const visitedTranscriptPaths = new Set<string>();
	for (const listed of sessions) {
		const isMainSession = listed.kanbanSessionId !== null && listed.kanbanSessionId === located.card.mainSessionId;
		if (!host.supportsAgent(listed.agent)) continue;
		let session: typeof listed | null = listed;
		// 接续链不会很长；上限只为防坏数据绕圈。
		for (let hop = 0; session && hop < 8; hop += 1) {
			const transcriptPath = session.transcriptPath ?? "";
			if (visitedTranscriptPaths.has(transcriptPath)) break;
			visitedTranscriptPaths.add(transcriptPath);
			const stats = await host.statTranscript(session);
			if (!stats) couldNotLookSomewhere = true;
			if (stats && stats.modifiedAtMs >= createdAtMs - TRANSCRIPT_MODIFIED_TIME_TOLERANCE_MS) {
				const read = await host.readTranscript(session);
				const parsed =
					read.status === "read" ? host.parseTranscript(session.agent, read.jsonlText, transcriptPath) : null;
				if (!parsed) couldNotLookSomewhere = true;
				else {
					lookedSomewhere = true;
					// 只有读成了的转录才算「有动静」：文件在、内容读不出来，说明不了对方在不在。
					if (isMainSession)
						latestMainSessionTranscriptModifiedAtMs = Math.max(
							latestMainSessionTranscriptModifiedAtMs ?? 0,
							stats.modifiedAtMs,
						);
					for (const input of parsed.inputs) {
						if (input.kind !== "prompt" || !input.text.includes(marker)) continue;
						return {
							marker: {
								found: true,
								messageLocator: `${session.agent}:${session.nativeSessionId}#${input.messageId}`,
							},
							latestMainSessionTranscriptModifiedAtMs,
						};
					}
				}
			} else if (stats) {
				// 通知创建之后没动过的转录不用读，但它读得到。
				lookedSomewhere = true;
			}
			const continuation: { nativeSessionId: string; transcriptPath: string } | null = await host
				.followContinuation(session)
				.catch(() => null);
			session = continuation
				? { ...session, nativeSessionId: continuation.nativeSessionId, transcriptPath: continuation.transcriptPath }
				: null;
		}
	}
	return {
		marker: couldNotLookSomewhere || !lookedSomewhere ? "unknown" : { found: false },
		latestMainSessionTranscriptModifiedAtMs,
	};
}

function describeTask(change: PendingDecisionChange): string {
	return `卡 ${change.task.taskId}`;
}

function changedToText(change: PendingDecisionChange): string {
	return change.change.kind === "superseded" ? `已被 ${change.change.currentReference} 取代` : "已被撤回";
}

// 重启后只重算这条通知的依据，不启动巡检、不新增发送记录。
export async function isRevisionNotificationStillPending(
	storage: RecordsStorage,
	target: DependentTask,
	key: string,
	text: string,
): Promise<boolean> {
	const index = await loadUtteranceIndex(storage);
	const ledger = await loadDecisionLedger(storage, index.utterances);
	const dependencies = await loadTaskDecisionDependencies(storage);
	if (index.unreadableLineCount || ledger.skippedChangeRecordCount || dependencies.skippedRecordCount)
		throw new Error("改口通知的决定记录暂不可核实。");
	const changes = findPendingDecisionChanges(ledger, dependencies.dependencies).filter(
		({ task }) =>
			task.workspaceId === target.workspaceId &&
			task.taskId === target.taskId &&
			task.taskCreatedAt === target.taskCreatedAt,
	);
	const notification = buildMissingNotifications(changes, [], storage.now()).find((item) =>
		key.startsWith(`user-intent-${item.notificationId}-`),
	);
	if (!notification) return false;
	const observations = await readRecordLines(recordsPaths.revisionNotifications(storage.rootDirectory));
	if (
		observations.unreadableLineCount ||
		observations.records.some((item) => !notificationRecordSchema.safeParse(item).success)
	)
		throw new Error("改口通知的回读记录暂不可核实。");
	const observed = projectRevisionNotifications(observations.records).find(
		(item) => item.notificationId === notification.notificationId,
	);
	if (observed?.state === "read_in_recipient_session") return false;
	const decision = ledger.decisions.find((item) => item.decisionId === notification.decisionId);
	const current = decision?.versions[decision.currentVersion - 1];
	return (
		text ===
		formatRevisionNotificationMessage(
			notification,
			current ? `${current.content}\n（这一版的状态：${current.status}）` : null,
		)
	);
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
	const allPending = findPendingDecisionChanges(ledger, dependencies.dependencies).filter(
		(c) =>
			!request.targets ||
			request.targets.some(
				(t) =>
					t.taskId === c.task.taskId &&
					t.taskCreatedAt === c.task.taskCreatedAt &&
					t.workspaceId === c.task.workspaceId,
			),
	);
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
				const recipient = await observeRecipientSessions(host, card, notification);
				// 上次发送确实没到（当场失败，或看板事后说没写进去）之后，要确认对方「现在在了」才重发：
				// 否则会话一直不在时，每次巡检都重发一遍，把次数白白用完。
				// 「在了」看的是卡的主会话：上次发送之后进程重新启动过且仍在，或转录有了新内容。
				const failedLastTimeAtMs =
					lastAttempt && (lastAttempt.accepted === false || lastDelivery?.outcome === "definitely_failed")
						? Date.parse(lastAttempt.attemptedAt)
						: null;
				const liveSince =
					failedLastTimeAtMs === null
						? null
						: await host
								.liveSessionStartedAt(card.workspace.workspaceId, card.card.mainSessionId)
								.catch(() => null);
				const activeSinceLastFailure =
					failedLastTimeAtMs === null ||
					(liveSince !== null && liveSince > failedLastTimeAtMs) ||
					(recipient.latestMainSessionTranscriptModifiedAtMs !== null &&
						recipient.latestMainSessionTranscriptModifiedAtMs > failedLastTimeAtMs);
				const observation: NotificationPatrolObservation = {
					markerInRecipientSession: recipient.marker,
					lastDeliveryOutcome: lastDelivery?.outcome ?? null,
					nativeAcceptance: lastDelivery?.nativeAcceptance ?? null,
					// 没启动过的卡收不了消息；其余的交给看板判断。实测：用户停下的会话，看板把消息留在队列里，会话重新启动时送达。
					recipientCanReceiveNow: card.card.columnId !== "backlog" && activeSinceLastFailure,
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
					// 发送说不准受理了没有（例如消息已经进了队列、回执没读到）时，当场按这次的键查一次看板的投递记录：
					// 查得到就以记录为准；确实没有记录才算没发成。查不了的按说不准处理，不重发。
					const outcomeAtSendTime =
						sent.outcome !== "unknown"
							? sent.outcome
							: await host
									.readProgramMessageDelivery({
										workspace: card.workspace,
										taskId: card.card.taskId,
										idempotencyKey,
									})
									.then(
										(report) => (report ? report.outcome : ("definitely_failed" as const)),
										() => "unknown" as const,
									);
					const accepted = outcomeAtSendTime !== "definitely_failed";
					records.push({
						v: 1,
						recordType: "notification_send_attempted",
						notificationId: notification.notificationId,
						idempotencyKey,
						attemptedAt: storage.now().toISOString(),
						accepted,
						detail: sent.detail,
					});
					if (!accepted) {
						// 当场就没发成：不能记成「已发出」，那样要等 30 分钟才有人看得见。
						state = "not_delivered";
						detail = `发送失败：${sent.detail}`;
					}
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
	// 登记过依据的卡，查不出依据有没有变时是按拦住处理的：卡自己看得到提示，这里让编排方也看得到。
	const recentUnknownStateBlocks = verdicts.records.filter(
		(record) =>
			record.recordType === "gate_verdict" &&
			(record.blockReason === "depended_decision_state_unknown" || record.blockReason === "check_timeout") &&
			typeof record.at === "string" &&
			now.getTime() - Date.parse(record.at) < GATE_ERRORS_LOOKBACK_MS,
	);
	if (recentUnknownStateBlocks.length > 0)
		observations.push({
			...baseObservation,
			mergeKey: "gate-unknown-state-blocks",
			summary: "最近一天里，有登记过依据的卡因为查不出依据有没有变而被拦住（只记录档下是放行并记下）。",
			source: "原话与决定巡检：查不出来而拦住",
			evidence: "kanban user-intent gate status",
			earliestSignAt: recentUnknownStateBlocks.map((record) => String(record.at)).sort()[0] ?? null,
			nextStep: "检查超时或看板、记录不可读。核对原因，修复后让卡重试。",
		});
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
		? await reconcilePendingItems(
				storage,
				observations,
				problems.length
					? []
					: request.targets
						? notifications
								.filter((n) =>
									request.targets?.some(
										(t) =>
											t.workspaceId === n.task.workspaceId &&
											t.taskId === n.task.taskId &&
											t.taskCreatedAt === n.task.taskCreatedAt,
									),
								)
								.map((n) => `revision-notification:${n.notificationId}`)
						: PATROL_MERGE_KEY_PREFIXES,
			)
		: [];
	return { changes, openPendingItems: allItems.filter((item) => !item.closure), gateMode, problems };
}
