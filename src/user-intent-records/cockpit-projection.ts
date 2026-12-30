// 供驾驶舱只读使用。不开收录、巡检、对账或修复，不把原话索引交给调用方。
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { type DecisionView, loadDecisionLedger } from "./decision-ledger";
import { pendingItemRecordSchema, projectPendingItems } from "./pending-items";
import {
	createRecordsStorage,
	fileExists,
	isMissingFileError,
	isPlainRecord,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
	USER_INTENT_RECORDS_FORMAT_VERSION,
} from "./records-storage";
import { notificationRecordSchema, projectRevisionNotifications } from "./revision-notifications";
import {
	buildUtteranceId,
	findUtteranceByReference,
	hasTypedContent,
	isUtteranceWithheldFromOutput,
	loadUtteranceIndex,
	sha256Hex,
	userWrittenWholeText,
	verifyQuoteAgainstUtterance,
} from "./utterance-index";

function incomplete(): never {
	throw new Error("原话与决定的来源记录不完整");
}
async function available(root: string, file: string) {
	if (!(await fileExists(file))) return false;
	const version = await readJsonFileIfPresent(recordsPaths.formatVersion(root));
	if (!isPlainRecord(version) || version.formatVersion !== USER_INTENT_RECORDS_FORMAT_VERSION) incomplete();
	return true;
}
export async function decisionFiles(root = resolveUserIntentRecordsRootDirectory()) {
	const dir = recordsPaths.utteranceDirectory(root);
	const paths = [
		recordsPaths.formatVersion(root),
		recordsPaths.decisionChanges(root),
		recordsPaths.browserSubmissions(root),
	];
	try {
		for (const name of (await readdir(dir)).sort()) if (name.endsWith(".jsonl")) paths.push(join(dir, name));
	} catch (e) {
		if (!isMissingFileError(e)) throw e;
	}
	return paths;
}
async function fingerprint(root: string, chatOnly = false) {
	const files = (await decisionFiles(root)).filter(
		(file) =>
			!chatOnly || (file !== recordsPaths.decisionChanges(root) && file !== recordsPaths.browserSubmissions(root)),
	);
	return JSON.stringify(
		await Promise.all(
			files.map(async (file) => {
				try {
					const s = await stat(file, { bigint: true });
					return [file, String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)];
				} catch (e) {
					if (!isMissingFileError(e)) throw e;
					return [file, null];
				}
			}),
		),
	);
}
// 撤题和打开原件都重新核对同一条原话。只读当前索引，不从决定摘录、历史副本或转录补证。
export async function readChatAnswer(
	reference: string,
	owner: {
		workspaceId: string;
		taskId: string;
		taskCreatedAt: number;
		sessionId: string;
		nativeSessionId: string | null;
	},
	agent: string,
	askedAt: number,
) {
	const root = resolveUserIntentRecordsRootDirectory();
	if (!(await available(root, recordsPaths.utteranceDirectory(root)))) return null;
	const version = await fingerprint(root, true);
	const index = await loadUtteranceIndex(createRecordsStorage(root), { includeBrowser: false });
	if (index.unreadableLineCount || version !== (await fingerprint(root, true))) incomplete();
	const u = findUtteranceByReference(index.utterances, reference);
	if (
		!u ||
		u.utteranceId !== buildUtteranceId(u) ||
		u.agent !== agent ||
		u.nativeSessionId !== owner.nativeSessionId ||
		u.kanbanTask?.workspaceId !== owner.workspaceId ||
		u.kanbanTask.taskId !== owner.taskId ||
		u.kanbanTask.taskCreatedAt !== owner.taskCreatedAt ||
		u.kanbanTask.conversationSessionId !== owner.sessionId ||
		!u.utteredAt ||
		!(Date.parse(u.utteredAt) > askedAt) ||
		Date.parse(u.utteredAt) > Date.now() ||
		u.kind !== "typed" ||
		(!hasTypedContent(u) && !(u.channel === "kanban_page_message" && u.inputMethod === "voice")) ||
		u.selection ||
		u.question ||
		u.supersededBy ||
		!["terminal", "terminal_mid_turn", "kanban_page_message"].includes(u.channel) ||
		isUtteranceWithheldFromOutput(u) ||
		u.textSha256 !== sha256Hex(u.text)
	)
		return null;
	const text = userWrittenWholeText(u);
	const quote = verifyQuoteAgainstUtterance(u, text);
	return quote.verified && (quote.grade === "typed" || quote.grade === "pasted_or_composed")
		? { utteranceId: u.utteranceId, text, digest: sha256Hex(text) }
		: null;
}
let cache: { version: string; decisions: DecisionView[] } | undefined;
export async function readCockpitDecisions() {
	const root = resolveUserIntentRecordsRootDirectory();
	if (!(await available(root, recordsPaths.decisionChanges(root)))) return null;
	const version = await fingerprint(root);
	if (cache?.version === version) return cache.decisions;
	const storage = createRecordsStorage(root);
	const index = await loadUtteranceIndex(storage);
	if (index.unreadableLineCount) incomplete();
	const ledger = await loadDecisionLedger(storage, index.utterances);
	if (ledger.skippedChangeRecordCount || version !== (await fingerprint(root))) incomplete();
	for (const decision of ledger.decisions) {
		if (
			decision.versions.some((v) => !Number.isFinite(Date.parse(v.recordedAt))) ||
			(decision.withdrawal && !Number.isFinite(Date.parse(decision.withdrawal.recordedAt)))
		)
			incomplete();
		for (const v of decision.versions) {
			// 核验失败或撤销的原话不得从历史引文副本重新暴露。
			for (const q of [
				...v.quotes,
				...v.confirmations.map((c) => c.quote),
				...(decision.withdrawal ? [decision.withdrawal.quote] : []),
			]) {
				if (q.hidden || !q.verified) {
					q.quoteText = "";
					q.sourceQuote = q.hidden ? "引文未显示" : "原话已不可核验";
					q.selectedOptions = null;
				}
			}
		}
	}
	cache = { version, decisions: ledger.decisions };
	return ledger.decisions;
}

export async function readCockpitPatrol() {
	const root = resolveUserIntentRecordsRootDirectory(),
		file = recordsPaths.pendingItems(root);
	if (!(await available(root, file))) return null;
	const read = await readRecordLines(file);
	if (read.unreadableLineCount || !(await fileExists(file))) incomplete();
	const open = new Map<string, string>(),
		closed = new Set<string>();
	for (const line of read.records) {
		const r = pendingItemRecordSchema.parse(line);
		if (closed.has(r.itemId)) {
			if (r.recordType === "pending_item_closed") continue;
			incomplete();
		}
		if (r.recordType === "pending_item_closed") {
			if (!open.has(r.itemId) || !Number.isFinite(Date.parse(r.closedAt))) incomplete();
			closed.add(r.itemId);
		} else {
			if (
				(open.has(r.itemId) && open.get(r.itemId) !== r.mergeKey) ||
				!Number.isFinite(Date.parse(r.observedAt)) ||
				(r.earliestSignAt !== null && !Number.isFinite(Date.parse(r.earliestSignAt)))
			)
				incomplete();
			open.set(r.itemId, r.mergeKey);
		}
	}
	const patrol = projectPendingItems(read.records);
	const notices = await readRecordLines(recordsPaths.revisionNotifications(root));
	const ids = new Map<string, string>();
	let damaged = notices.unreadableLineCount > 0;
	for (const line of notices.records) {
		const r = notificationRecordSchema.safeParse(line);
		if (!r.success) {
			damaged = true;
			break;
		}
		const { recordType, notificationId } = r.data;
		if (recordType === "notification_created") {
			const key = JSON.stringify([r.data.task, r.data.dependedReference, r.data.changedTo]);
			if (ids.has(notificationId) && ids.get(notificationId) !== key) damaged = true;
			ids.set(notificationId, key);
		} else if (!ids.has(notificationId)) damaged = true;
	}
	if (damaged && patrol.some((p) => p.mergeKey.startsWith("revision-notification:"))) incomplete();
	const byKey = new Map(
		projectRevisionNotifications(notices.records).map((n) => [`revision-notification:${n.notificationId}`, n]),
	);
	return patrol.map((p) => {
		const n = damaged ? undefined : byKey.get(p.mergeKey);
		const matched =
			n && p.subject.workspaceId === n.task.workspaceId && p.subject.taskId === n.task.taskId ? n : undefined;
		return { p, notification: matched };
	});
}
