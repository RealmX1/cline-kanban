// 收录：把看板登记过的会话（和手动指定的会话）里的用户原话收进索引，并记下每个会话看到了哪里、没看的为什么没看。
// 查询之前会先跑一遍带时间预算的收录，新近变动的会话先看，所以刚说完的话也查得到；预算用完就如实说「没追平」。
import { type CodexInventory, createCodexInventoryReader, readCodexUtteranceHistory } from "./codex-utterance-history";
import type {
	HostDeliveryRead,
	HostDeliveryRecord,
	HostSession,
	HostTaskCard,
	HostWorkspace,
	UserIntentHostAccess,
} from "./host-access";
import {
	ensureRecordsRoot,
	isPlainRecord,
	type RecordsStorage,
	readJsonFileIfPresent,
	recordsPaths,
	writeJsonFileAtomic,
} from "./records-storage";
import {
	classifySessionUserInputs,
	type DeliveryRecordForClassification,
	indexOtherSessionDeliveriesByBody,
	matchesTaskPrompt,
	type ParsedUserInput,
	type SessionClassificationResult,
	UTTERANCE_CLASSIFIER_VERSION,
	type UtteranceExclusionReason,
} from "./utterance-collection";
import { appendUtterances, loadUtteranceIndex, retractUtterance, type UtteranceRecord } from "./utterance-index";

export const SESSION_COVERAGE_STATUSES = [
	"collected",
	"unreadable",
	"unsupported_agent",
	"delivery_registry_unreadable",
	"not_caught_up",
] as const;
export type SessionCoverageStatus = (typeof SESSION_COVERAGE_STATUSES)[number];

export interface CodexFile {
	path: string;
	stat: { sizeBytes: number; modifiedAtMs: number } | null;
}

export interface SessionCoverage {
	deliveryRevision?: string | null;
	agent: string;
	nativeSessionId: string;
	workspaceId: string | null;
	kanbanSessionId: string | null;
	taskId: string | null;
	transcriptPath: string | null;
	status: SessionCoverageStatus;
	codexFiles?: CodexFile[];
	/** 没读到的原因；读到了为 null。 */
	reason: string | null;
	sizeBytes: number | null;
	modifiedAtMs: number | null;
	parserVersion: string | null;
	redactionPolicyVersion: string | null;
	classifierVersion: number | null;
	utteranceCount: number;
	duplicateOfOtherSessionCount: number;
	excludedCounts: Partial<Record<UtteranceExclusionReason, number>>;
	/** 这次有东西没判断成（原因写在 reason 里），下次收录要重看，即使转录没变。 */
	needsRecheck: boolean;
	/**
	 * 对话被搬到另一份转录里接着进行时，接续的那一份。记下来是因为之后新消息只写进接续的那份，
	 * 原来这份不再变；不记的话，原来这份「没变」被跳过，接续的那份就再也没人看了。
	 */
	continuation?: { nativeSessionId: string; transcriptPath: string } | null;
	checkedAt: string;
}

export interface UtteranceCoverageFile {
	v: 1;
	sessions: Record<string, SessionCoverage>;
	/** 每个项目里看到过的最早一条投递登记的时间。只会往早改：早于它的消息对不上登记不说明任何问题。 */
	earliestDeliveryRegisteredAtByWorkspaceId: Record<string, string>;
	/** 查到过的建卡人（建卡之后不会变），键是「项目、卡号、建卡时间」。 */
	taskCreatorCategoryByCardKey: Record<string, string>;
	lastRun: { startedAt: string; finishedAt: string; caughtUp: boolean; sessionsNotCaughtUp: number } | null;
}

export function sessionCoverageKey(session: Pick<HostSession, "agent" | "nativeSessionId">): string {
	return `${session.agent}:${session.nativeSessionId}`;
}

export async function readUtteranceCoverage(storage: RecordsStorage): Promise<UtteranceCoverageFile> {
	const stored = await readJsonFileIfPresent(recordsPaths.utteranceCoverage(storage.rootDirectory));
	if (isPlainRecord(stored) && stored.v === 1 && isPlainRecord(stored.sessions)) {
		const file = stored as unknown as UtteranceCoverageFile;
		return {
			v: 1,
			sessions: file.sessions,
			earliestDeliveryRegisteredAtByWorkspaceId: file.earliestDeliveryRegisteredAtByWorkspaceId ?? {},
			taskCreatorCategoryByCardKey: file.taskCreatorCategoryByCardKey ?? {},
			lastRun: file.lastRun ?? null,
		};
	}
	return {
		v: 1,
		sessions: {},
		earliestDeliveryRegisteredAtByWorkspaceId: {},
		taskCreatorCategoryByCardKey: {},
		lastRun: null,
	};
}

export interface CollectionRequest {
	storage: RecordsStorage;
	host: UserIntentHostAccess;
	/** 最多花多久；null 表示不限（补收用）。 */
	timeBudgetMs: number | null;
	/** 只看这些项目；不给就看全部。 */
	workspaceIds?: readonly string[];
	/** 手动指定的会话（看板没登记的也可以）。 */
	additionalSessions?: readonly HostSession[];
	/** 单调时钟，测试里可替换。 */
	elapsedMs?: () => number;
}

export interface CollectionReport {
	caughtUp: boolean;
	sessionsKnown: number;
	sessionsLookedAt: number;
	sessionsNotCaughtUp: number;
	utterancesAdded: number;
	utterancesReclassified: number;
	utterancesRetracted: number;
	/** 这次没读到的会话和原因。 */
	notRead: { agent: string; nativeSessionId: string; taskId: string | null; reason: string }[];
	/** 列不出会话的项目和原因。 */
	workspacesNotListed: { workspaceId: string; reason: string }[];
}

interface WorkItem {
	deliveryRevision?: string | null;
	codex?: CodexInventory;
	session: HostSession;
	workspace: HostWorkspace | null;
	card: HostTaskCard | null;
	sizeBytes: number | null;
	modifiedAtMs: number | null;
}

function unsupportedReason(agent: string) {
	return `尚未核验 ${agent} 会话的输入来源，未收录`;
}
const REVIEW_COMMENTS_SOURCE_LABEL = "评审意见";

function toClassificationDelivery(
	delivery: HostDeliveryRecord,
	normalize: (text: string) => string,
): DeliveryRecordForClassification {
	// 别的设备转来的消息，标签前面多一段设备名；看最后一段。
	const label = delivery.sourceLabel?.split(" · ").at(-1) ?? null;
	return {
		contextOnly: delivery.contextOnly,
		messageType: delivery.messageType,
		voice: delivery.voice && delivery.messageType === "human_message",
		voiceComposed: delivery.voiceComposed,
		isComposedReviewComments: delivery.messageType === "human_message" && label === REVIEW_COMMENTS_SOURCE_LABEL,
		normalizedBody: normalize(delivery.text),
		registeredAt: delivery.registeredAt,
	};
}

function isSameUtteranceContent(left: UtteranceRecord, right: UtteranceRecord): boolean {
	return (
		left.textSha256 === right.textSha256 &&
		left.kind === right.kind &&
		left.selection === right.selection &&
		left.supersededBy === right.supersededBy &&
		left.channel === right.channel &&
		left.inputMethod === right.inputMethod &&
		JSON.stringify(left.spans) === JSON.stringify(right.spans) &&
		JSON.stringify(left.question) === JSON.stringify(right.question)
	);
}

function inventoryStats({ files }: CodexInventory) {
	if (files.every((file) => !file.stat)) return null;
	return {
		sizeBytes: files.reduce((total, file) => total + (file.stat?.sizeBytes ?? 0), 0),
		modifiedAtMs: Math.max(...files.map((file) => file.stat?.modifiedAtMs ?? 0)),
	};
}

const COVERAGE_FLUSH_EVERY_SESSIONS = 25;

export async function collectUtterances(request: CollectionRequest): Promise<CollectionReport> {
	const { storage, host } = request;
	await ensureRecordsRoot(storage);
	const startedAtMs = Date.now();
	const elapsedMs = request.elapsedMs ?? (() => Date.now() - startedAtMs);
	const startedAt = storage.now().toISOString();
	const versions = host.parsingVersions();
	const device = await host.deviceLabel();
	const coverage = await readUtteranceCoverage(storage);
	const report: CollectionReport = {
		caughtUp: true,
		sessionsKnown: 0,
		sessionsLookedAt: 0,
		sessionsNotCaughtUp: 0,
		utterancesAdded: 0,
		utterancesReclassified: 0,
		utterancesRetracted: 0,
		notRead: [],
		workspacesNotListed: [],
	};

	// 第一步：列出全部会话，挑出需要看的（没看过、上次没读到、转录变了、规则版本变了）。
	const workItems: WorkItem[] = [];
	const seenKeys = new Set<string>();
	const pendingCoverage = new Map<string, SessionCoverage>();
	// 每个项目里知道的全部看板会话。比对投递登记时要拿全：分叉出来的会话带着来源会话的历史副本，
	// 来源会话这一轮没变、不用重看，它名下的登记照样要拿来对。
	const knownKanbanSessionIdsByWorkspaceId = new Map<string, Set<string>>();
	const readInventory = createCodexInventoryReader(host);
	const considerSession = async (session: HostSession, workspace: HostWorkspace | null, card: HostTaskCard | null) => {
		const key = sessionCoverageKey(session);
		if (seenKeys.has(key)) return;
		seenKeys.add(key);
		report.sessionsKnown += 1;
		if (session.workspaceId && session.kanbanSessionId) {
			const known = knownKanbanSessionIdsByWorkspaceId.get(session.workspaceId) ?? new Set<string>();
			known.add(session.kanbanSessionId);
			knownKanbanSessionIdsByWorkspaceId.set(session.workspaceId, known);
		}
		const previous = coverage.sessions[key];
		if (!host.supportsAgent(session.agent)) {
			if (previous?.status !== "unsupported_agent" || previous.reason !== unsupportedReason(session.agent))
				pendingCoverage.set(key, {
					...emptyCoverage(session, storage.now().toISOString()),
					status: "unsupported_agent",
					reason: unsupportedReason(session.agent),
				});
			return;
		}
		const codex =
			session.agent === "codex" && session.transcriptPath
				? await readInventory(
						session,
						previous?.codexFiles?.map((file) => file.path) ??
							(previous?.transcriptPath ? [previous.transcriptPath] : []),
					)
				: undefined;
		const stats = codex ? inventoryStats(codex) : await host.statTranscript(session);
		const deliveryRevision =
			session.workspaceId && session.kanbanSessionId && host.deliveryRevision
				? await host.deliveryRevision(session.workspaceId, session.kanbanSessionId).catch(() => null)
				: undefined;
		const unchanged =
			previous?.status === "collected" &&
			deliveryRevision !== null &&
			deliveryRevision === previous.deliveryRevision &&
			!previous.needsRecheck &&
			!codex?.gap &&
			(!codex || JSON.stringify(previous.codexFiles) === JSON.stringify(codex.files)) &&
			stats !== null &&
			previous.sizeBytes === stats.sizeBytes &&
			previous.modifiedAtMs === stats.modifiedAtMs &&
			previous.parserVersion === versions.parserVersion &&
			previous.redactionPolicyVersion === versions.redactionPolicyVersion &&
			previous.classifierVersion === UTTERANCE_CLASSIFIER_VERSION;
		if (unchanged) {
			// 这份没变，但对话可能早就搬到接续的那份里了：接续的那份照样要看有没有新消息。
			if (previous.continuation && previous.continuation.transcriptPath !== session.transcriptPath)
				await considerSession(
					{
						...session,
						nativeSessionId: previous.continuation.nativeSessionId,
						transcriptPath: previous.continuation.transcriptPath,
					},
					workspace,
					card,
				);
			return;
		}
		// 转录一直读不到、且情况没变的，不必每次都重试到底：照旧记着原因即可。
		if (previous?.status === "unreadable" && stats === null && previous.transcriptPath === session.transcriptPath) {
			report.notRead.push({
				agent: session.agent,
				nativeSessionId: session.nativeSessionId,
				taskId: session.task?.taskId ?? null,
				reason: previous.reason ?? "读不到",
			});
			return;
		}
		workItems.push({
			deliveryRevision,
			codex,
			session,
			workspace,
			card,
			sizeBytes: stats?.sizeBytes ?? null,
			modifiedAtMs: stats?.modifiedAtMs ?? null,
		});
	};

	const workspaces = (await host.listWorkspaces()).filter(
		(workspace) => !request.workspaceIds || request.workspaceIds.includes(workspace.workspaceId),
	);
	const cardsByWorkspaceId = new Map<string, Map<string, HostTaskCard>>();
	for (const workspace of workspaces) {
		try {
			const cards = new Map((await host.listTaskCards(workspace.workspaceId)).map((card) => [card.taskId, card]));
			cardsByWorkspaceId.set(workspace.workspaceId, cards);
			for (const session of await host.listSessions(workspace.workspaceId)) {
				const card = session.task ? (cards.get(session.task.taskId) ?? null) : null;
				// 卡号被后来的新卡重用时，旧会话不算到新卡头上。
				const sameCard = card && session.task && card.taskCreatedAt === session.task.taskCreatedAt ? card : null;
				await considerSession(session, workspace, sameCard);
			}
		} catch (error) {
			report.workspacesNotListed.push({
				workspaceId: workspace.workspaceId,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}
	for (const session of request.additionalSessions ?? []) await considerSession(session, null, null);

	// 新近变动的先看：用户刚说的话在最近动过的转录里。
	workItems.sort((left, right) => (right.modifiedAtMs ?? 0) - (left.modifiedAtMs ?? 0));

	const index = await loadUtteranceIndex(storage);
	const utteranceById = new Map<string, UtteranceRecord>();
	const utteranceIdByDedupKey = new Map<string, string>();
	const utteranceIdsBySession = new Map<string, Set<string>>();
	const rememberUtterance = (utterance: UtteranceRecord) => {
		utteranceById.set(utterance.utteranceId, utterance);
		utteranceIdByDedupKey.set(utterance.dedupKey, utterance.utteranceId);
		const sessionKey = sessionCoverageKey(utterance);
		const ids = utteranceIdsBySession.get(sessionKey) ?? new Set<string>();
		ids.add(utterance.utteranceId);
		utteranceIdsBySession.set(sessionKey, ids);
	};
	for (const utterance of index.utterances) rememberUtterance(utterance);
	const deliveriesByWorkspaceId = new Map<
		string,
		{
			bySessionId: Map<string, HostDeliveryRecord[]>;
			bindSession: HostDeliveryRead["bindSession"];
			earliestRegisteredAt: string | null;
			unreadableReason: string | null;
			indexDeliveriesOfOtherSessions: (
				ownSessionId: string | null,
			) => ReadonlyMap<string, readonly DeliveryRecordForClassification[]>;
		}
	>();
	const earliestDeliveryRegisteredAtByWorkspaceId = { ...coverage.earliestDeliveryRegisteredAtByWorkspaceId };
	const taskCreatorCategoryByCardKey = { ...coverage.taskCreatorCategoryByCardKey };

	const loadWorkspaceDeliveries = async (workspaceId: string, kanbanSessionIds: readonly string[]) => {
		const cached = deliveriesByWorkspaceId.get(workspaceId);
		if (cached) return cached;
		const read = await host.listDeliveries(workspaceId, kanbanSessionIds);
		const bySessionId = new Map<string, HostDeliveryRecord[]>();
		let earliestRegisteredAt: string | null = earliestDeliveryRegisteredAtByWorkspaceId[workspaceId] ?? null;
		for (const delivery of read.deliveries) {
			const bucket = bySessionId.get(delivery.kanbanSessionId) ?? [];
			bucket.push(delivery);
			bySessionId.set(delivery.kanbanSessionId, bucket);
			if (delivery.registeredAt && (!earliestRegisteredAt || delivery.registeredAt < earliestRegisteredAt))
				earliestRegisteredAt = delivery.registeredAt;
		}
		if (earliestRegisteredAt) earliestDeliveryRegisteredAtByWorkspaceId[workspaceId] = earliestRegisteredAt;
		// 每个会话各要一份「除它自己以外」的索引；先把全部登记归一化一次，按需再分。
		const normalizedBySessionId = new Map<string, DeliveryRecordForClassification[]>();
		for (const [sessionId, records] of bySessionId)
			normalizedBySessionId.set(
				sessionId,
				records.map((delivery) => toClassificationDelivery(delivery, host.normalizeDeliveryBody)),
			);
		const otherSessionIndexBySessionId = new Map<string, Map<string, DeliveryRecordForClassification[]>>();
		const indexDeliveriesOfOtherSessions = (ownSessionId: string | null) => {
			const key = ownSessionId ?? "";
			let index = otherSessionIndexBySessionId.get(key);
			if (!index) {
				index = indexOtherSessionDeliveriesByBody(
					[...normalizedBySessionId].flatMap(([sessionId, records]) =>
						sessionId === ownSessionId ? [] : records,
					),
				);
				otherSessionIndexBySessionId.set(key, index);
			}
			return index;
		};
		const loaded = {
			bindSession: read.bindSession,
			bySessionId,
			earliestRegisteredAt,
			unreadableReason: read.unreadableReason,
			indexDeliveriesOfOtherSessions,
		};
		deliveriesByWorkspaceId.set(workspaceId, loaded);
		return loaded;
	};

	const flushCoverage = async (finished: boolean) => {
		if (pendingCoverage.size === 0 && !finished) return;
		const path = recordsPaths.utteranceCoverage(storage.rootDirectory);
		await storage.withFileLock(path, async () => {
			const latest = await readUtteranceCoverage(storage);
			for (const [key, value] of pendingCoverage) latest.sessions[key] = value;
			for (const [workspaceId, earliest] of Object.entries(earliestDeliveryRegisteredAtByWorkspaceId)) {
				const stored = latest.earliestDeliveryRegisteredAtByWorkspaceId[workspaceId];
				if (!stored || earliest < stored) latest.earliestDeliveryRegisteredAtByWorkspaceId[workspaceId] = earliest;
			}
			Object.assign(latest.taskCreatorCategoryByCardKey, taskCreatorCategoryByCardKey);
			if (finished)
				latest.lastRun = {
					startedAt,
					finishedAt: storage.now().toISOString(),
					caughtUp: report.caughtUp,
					sessionsNotCaughtUp: report.sessionsNotCaughtUp,
				};
			await writeJsonFileAtomic(path, latest);
		});
		pendingCoverage.clear();
	};

	// 第二步：逐个会话读、分类、对账。
	for (const [position, item] of workItems.entries()) {
		const key = sessionCoverageKey(item.session);
		const checkedAt = storage.now().toISOString();
		if (request.timeBudgetMs !== null && elapsedMs() > request.timeBudgetMs) {
			report.caughtUp = false;
			report.sessionsNotCaughtUp = workItems.length - position;
			for (const rest of workItems.slice(position)) {
				const restKey = sessionCoverageKey(rest.session);
				const previous = coverage.sessions[restKey];
				pendingCoverage.set(restKey, {
					...(previous ?? emptyCoverage(rest.session, checkedAt)),
					status: "not_caught_up",
					reason: "这次收录的时间用完了，还没看到这个会话",
					checkedAt,
				});
			}
			break;
		}
		report.sessionsLookedAt += 1;
		const base = emptyCoverage(item.session, checkedAt);
		if (item.codex) base.codexFiles = coverage.sessions[key]?.codexFiles ?? item.codex.files;
		const markNotRead = (status: SessionCoverageStatus, reason: string) => {
			pendingCoverage.set(key, { ...base, status, reason });
			report.notRead.push({
				agent: item.session.agent,
				nativeSessionId: item.session.nativeSessionId,
				taskId: item.session.task?.taskId ?? null,
				reason,
			});
		};

		let deliveries: DeliveryRecordForClassification[] = [];
		let parseForSession: ReturnType<NonNullable<HostDeliveryRead["bindSession"]>>;
		let otherSessionDeliveriesByBody: ReadonlyMap<string, readonly DeliveryRecordForClassification[]> | undefined;
		let earliestDeliveryRegisteredAt: string | null = null;
		if (item.session.workspaceId) {
			const loaded = await loadWorkspaceDeliveries(item.session.workspaceId, [
				...(knownKanbanSessionIdsByWorkspaceId.get(item.session.workspaceId) ?? []),
			]);
			if (loaded.unreadableReason) {
				// 登记读不出来时分不清哪些是程序发的，宁可这次不收。
				markNotRead("delivery_registry_unreadable", loaded.unreadableReason);
				continue;
			}
			earliestDeliveryRegisteredAt = loaded.earliestRegisteredAt;
			parseForSession = loaded.bindSession?.(item.session);
			deliveries = (
				item.session.kanbanSessionId ? (loaded.bySessionId.get(item.session.kanbanSessionId) ?? []) : []
			).map((delivery) => toClassificationDelivery(delivery, host.normalizeDeliveryBody));
			otherSessionDeliveriesByBody = loaded.indexDeliveriesOfOtherSessions(item.session.kanbanSessionId);
		}
		let gap: string | null = null;
		let nativeSessionId = item.session.nativeSessionId;
		let hasOpening = true;
		let parts: { path: string; inputs: ParsedUserInput[] }[];
		if (item.codex) {
			const history = await readCodexUtteranceHistory(
				host,
				item.session,
				item.codex,
				index.codexLineSources,
				parseForSession,
			);
			const stats = inventoryStats(item.codex);
			item.sizeBytes = stats?.sizeBytes ?? null;
			item.modifiedAtMs = stats?.modifiedAtMs ?? null;
			parts = history.parts;
			hasOpening = history.parts[0]?.threadId === nativeSessionId;
			gap = history.gap;
			if (!parts.length) {
				markNotRead("unreadable", gap ?? "没有可核对的 Codex 分片");
				continue;
			}
		} else {
			const read = await host.readTranscript(item.session);
			if (read.status === "unreadable") {
				markNotRead("unreadable", read.reason);
				continue;
			}
			gap = read.incompleteReason ?? null;
			const path = read.sourcePath ?? item.session.transcriptPath ?? "";
			try {
				const parsed = parseForSession
					? parseForSession(item.session.agent, read.jsonlText, path)
					: host.parseTranscript(item.session.agent, read.jsonlText, path);
				if (item.session.agent === "antigravity" && (!parsed || parsed.nativeSessionId !== nativeSessionId))
					throw new Error("Antigravity 会话身份无法核验");
				nativeSessionId ||= parsed?.nativeSessionId ?? "";
				parts = parsed ? [{ path, inputs: parsed.inputs }] : [];
			} catch (error) {
				markNotRead("unreadable", `解析转录出错：${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			item.sizeBytes = read.sizeBytes;
			item.modifiedAtMs = read.modifiedAtMs;
		}
		// 这个会话自己的开场登记时间：转录里早于它的消息只能是从别的会话带过来的历史。
		const sessionStartedAt =
			deliveries
				.filter((delivery) => delivery.messageType === "session_startup" && delivery.registeredAt)
				.map((delivery) => delivery.registeredAt as string)
				.sort()[0] ?? null;

		// 建卡时的首条消息算不算用户的话，要看建卡的是谁。查不到时这次不收它、也不撤销以前收的，下次重看。
		let taskCreatedByHumanUser = false;
		let creatorUnknown = false;
		const hasStartup = deliveries.some((delivery) => delivery.messageType === "session_startup");
		// 侧会话可以有自己的启动登记，同时继承主会话缺登记的开场。两份证据各自核对。
		const first = hasOpening ? parts[0]?.inputs[0] : undefined;
		const normalizedTaskPrompt = item.card?.initialPrompt && host.normalizeDeliveryBody(item.card.initialPrompt);
		const firstInputMatchesTaskPrompt =
			!!normalizedTaskPrompt &&
			!!first &&
			!!item.card &&
			matchesTaskPrompt(first, normalizedTaskPrompt, item.card.taskCreatedAt);
		if (hasStartup || firstInputMatchesTaskPrompt) {
			// 删卡后每日统计有时仍记着卡号及代次，照原身份查账本，不借用同号新卡。
			const { workspaceId, task, kanbanSessionId } = item.session;
			if (!task || !workspaceId) creatorUnknown = true;
			else if (kanbanSessionId === task.taskId && !item.card?.fromIndependentTaskDraft) {
				const cardKey = `${workspaceId}\n${task.taskId}\n${task.taskCreatedAt}`;
				let category: string | null = taskCreatorCategoryByCardKey[cardKey] ?? null;
				if (!category) {
					category = await host.queryTaskCreatorCategory({ workspaceId, ...task }).catch(() => null);
					if (category) taskCreatorCategoryByCardKey[cardKey] = category;
				}
				taskCreatedByHumanUser = category === "human_user";
				creatorUnknown = category === null;
			}
		}

		const classified: SessionClassificationResult = {
			utterances: [],
			excludedStartupMessageIds: new Set(),
			excludedCounts: {},
		};
		const observed = new Set<string>();
		for (const part of parts) {
			for (const input of part.inputs) observed.add(input.messageId);
			const result = classifySessionUserInputs(part.inputs, {
				device,
				agent: item.session.agent,
				nativeSessionId,
				transcriptPath: part.path,
				kanbanTask:
					item.session.workspaceId && item.session.task
						? {
								workspaceId: item.session.workspaceId,
								taskId: item.session.task.taskId,
								taskCreatedAt: item.session.task.taskCreatedAt,
								conversationSessionId: item.session.kanbanSessionId,
							}
						: null,
				isKanbanSession: item.session.kanbanSessionId !== null,
				deliveries,
				firstInputMatchesTaskPrompt: part === parts[0] && firstInputMatchesTaskPrompt,
				normalizedTaskPrompt,
				otherSessionDeliveriesByBody,
				sessionStartedAt,
				taskCreatedByHumanUser,
				earliestDeliveryRegisteredAt,
				harnessMarksPastedContent: item.session.agent === "claude",
				rejectUtteranceText: host.rejectTextCarryingQuotaInformation,
				redactionPolicyVersion: versions.redactionPolicyVersion,
				collectedAt: checkedAt,
			});

			classified.utterances.push(...result.utterances);
			for (const id of result.excludedStartupMessageIds) classified.excludedStartupMessageIds.add(id);
			for (const reason of Object.keys(result.excludedCounts) as UtteranceExclusionReason[])
				classified.excludedCounts[reason] =
					(classified.excludedCounts[reason] ?? 0) + (result.excludedCounts[reason] ?? 0);
		}
		// 对账：新的追加；内容变了的追加一条新记录；这次不再算原话的追加撤销。已收的正文不改不删。
		const toAppend: UtteranceRecord[] = [];
		const producedIds = new Set<string>();
		let duplicateOfOtherSessionCount = 0;
		for (const utterance of classified.utterances) {
			if (producedIds.has(utterance.utteranceId)) continue;
			const existing = utteranceById.get(utterance.utteranceId);
			if (existing) {
				producedIds.add(utterance.utteranceId);
				if (!isSameUtteranceContent(existing, utterance)) {
					toAppend.push(utterance);
					report.utterancesReclassified += 1;
				}
				continue;
			}
			// 分叉出的会话带着父会话消息的副本：同一条只收一次，出处留最先收到的那份。
			const sameMessageElsewhere = utteranceIdByDedupKey.get(utterance.dedupKey);
			if (
				sameMessageElsewhere &&
				sameMessageElsewhere !== utterance.utteranceId &&
				!index.retractedUtteranceIds.has(utterance.utteranceId)
			) {
				duplicateOfOtherSessionCount += 1;
				continue;
			}
			producedIds.add(utterance.utteranceId);
			toAppend.push(utterance);
			report.utterancesAdded += 1;
		}
		const sessionKey = sessionCoverageKey({ agent: item.session.agent, nativeSessionId });
		// 建卡人暂时查不到，旧版认成普通终端键入的题面也等下次再判。其他消息照常对账。
		const noLongerProduced = [...(utteranceIdsBySession.get(sessionKey) ?? [])].filter((utteranceId) => {
			if (gap || !parts.length || producedIds.has(utteranceId)) return false;
			const previous = utteranceById.get(utteranceId);
			// 即使文件齐全，回退后消失的消息也不能当成程序投递。只撤这次确实看见且分类排除的消息。
			if (
				previous &&
				!observed.has(previous.messageId) &&
				(item.codex || item.session.agent === "antigravity" || previous.supersededBy)
			)
				return false;
			if (!creatorUnknown || !previous) return true;
			return (
				previous.channel !== "kanban_task_creation" && !classified.excludedStartupMessageIds.has(previous.messageId)
			);
		});
		await appendUtterances(storage, toAppend);
		for (const utterance of toAppend) rememberUtterance(utterance);
		for (const utteranceId of noLongerProduced) {
			const utterance = utteranceById.get(utteranceId);
			if (!utterance) continue;
			await retractUtterance(storage, utteranceId, "重看这个会话后，这条不再算用户亲手输入");
			utteranceById.delete(utteranceId);
			utteranceIdsBySession.get(sessionKey)?.delete(utteranceId);
			if (utteranceIdByDedupKey.get(utterance.dedupKey) === utteranceId)
				utteranceIdByDedupKey.delete(utterance.dedupKey);
			report.utterancesRetracted += 1;
		}

		// 对话被搬到另一份转录里接着进行时，记下接续的那份，并把它也排进来。
		if (gap) {
			markNotRead("unreadable", gap);
			continue;
		}
		const continuation = await host.followContinuation(item.session);
		const continuedElsewhere =
			continuation && continuation.transcriptPath !== item.session.transcriptPath ? continuation : null;
		pendingCoverage.set(key, {
			...base,
			nativeSessionId,
			status: "collected",
			codexFiles: item.codex?.files,
			sizeBytes: item.sizeBytes,
			modifiedAtMs: item.modifiedAtMs,
			parserVersion: versions.parserVersion,
			redactionPolicyVersion: versions.redactionPolicyVersion,
			classifierVersion: UTTERANCE_CLASSIFIER_VERSION,
			deliveryRevision: item.deliveryRevision,
			utteranceCount: producedIds.size,
			duplicateOfOtherSessionCount,
			excludedCounts: classified.excludedCounts,
			needsRecheck: creatorUnknown,
			reason: creatorUnknown ? "建卡的是谁查不到，建卡时的首条消息这次没收" : null,
			continuation: continuedElsewhere,
		});

		if (continuedElsewhere) {
			const continued: HostSession = {
				...item.session,
				nativeSessionId: continuedElsewhere.nativeSessionId,
				transcriptPath: continuedElsewhere.transcriptPath,
			};
			if (!seenKeys.has(sessionCoverageKey(continued))) {
				seenKeys.add(sessionCoverageKey(continued));
				report.sessionsKnown += 1;
				const stats = await host.statTranscript(continued);
				workItems.push({
					session: continued,
					workspace: item.workspace,
					card: item.card,
					sizeBytes: stats?.sizeBytes ?? null,
					modifiedAtMs: stats?.modifiedAtMs ?? null,
				});
			}
		}

		if (pendingCoverage.size >= COVERAGE_FLUSH_EVERY_SESSIONS) await flushCoverage(false);
	}

	await flushCoverage(true);
	return report;
}

function emptyCoverage(session: HostSession, checkedAt: string): SessionCoverage {
	return {
		agent: session.agent,
		nativeSessionId: session.nativeSessionId,
		workspaceId: session.workspaceId,
		kanbanSessionId: session.kanbanSessionId,
		taskId: session.task?.taskId ?? null,
		transcriptPath: session.transcriptPath,
		status: "collected",
		reason: null,
		sizeBytes: null,
		modifiedAtMs: null,
		parserVersion: null,
		redactionPolicyVersion: null,
		classifierVersion: null,
		utteranceCount: 0,
		duplicateOfOtherSessionCount: 0,
		excludedCounts: {},
		needsRecheck: false,
		checkedAt,
	};
}

/** 默认的查询前收录预算。 */
export const DEFAULT_COLLECTION_TIME_BUDGET_MS = 20_000;
