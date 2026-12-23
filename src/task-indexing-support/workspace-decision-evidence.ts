import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../core/api-contract";
import { type EvidenceQuery, matchesTaskFilter, type WorkspaceEvidence } from "../core/task-evidence-search-contract";
import { doesConversationSessionBelongToTask } from "../core/task-main-conversation-session-binding";
import { decisionChangeRecordSchema, projectDecisionLedger } from "../user-intent-records/decision-ledger";
import {
	createRecordsStorage,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
	USER_INTENT_RECORDS_FORMAT_VERSION,
} from "../user-intent-records/records-storage";
import { findUtteranceByReference, loadUtteranceIndex } from "../user-intent-records/utterance-index";
import { hitRelevance, TaskEvidenceIndex } from "./task-evidence-index";

async function readDecisions() {
	const root = resolveUserIntentRecordsRootDirectory();
	const format = await readJsonFileIfPresent(recordsPaths.formatVersion(root));
	if (!format) return null;
	if (
		typeof format !== "object" ||
		!("formatVersion" in format) ||
		format.formatVersion !== USER_INTENT_RECORDS_FORMAT_VERSION
	)
		throw Error("未知台账格式");
	const changes = await readRecordLines(recordsPaths.decisionChanges(root));
	if (changes.unreadableLineCount) throw Error("台账记录不可读");
	if (!changes.records.length) return null;
	const { utterances, unreadableLineCount } = await loadUtteranceIndex(createRecordsStorage(root));
	if (unreadableLineCount) throw Error("原话记录不完整");
	const ledger = projectDecisionLedger(changes.records, utterances);
	if (ledger.skippedChangeRecordCount) throw Error("台账记录不完整");
	const decisions = new Map(ledger.decisions.map((decision) => [decision.decisionId, decision]));
	const entries = changes.records.map((raw) => decisionChangeRecordSchema.parse(raw));
	return { entries, decisions, utterances };
}

// 多项目共用当前一次查询的投影。下一次请求重新读取原件，确保撤回的决定及时失效。
export function createDecisionReader() {
	let pending: ReturnType<typeof readDecisions> | undefined;
	return () => {
		pending ??= readDecisions();
		return pending;
	};
}

// 台账私有且可撤回。仅投影所有依据都仍能逐字核实并绑定到此工作区现存卡和会话的版本。
// 不传播原始台账、隐藏引文、跨工作区决定或未核验的外部来源。
export async function mergeWorkspaceDecisions(
	workspaceId: string,
	cards: readonly RuntimeBoardCard[],
	sessions: Record<string, RuntimeTaskSessionSummary>,
	query: EvidenceQuery,
	result: WorkspaceEvidence,
	deadline = Number.POSITIVE_INFINITY,
	read = readDecisions,
): Promise<WorkspaceEvidence> {
	let index: TaskEvidenceIndex | undefined;
	try {
		if (Date.now() >= deadline) throw Error("检索超时");
		const snapshot = await read();
		if (!snapshot) return result;
		const { entries, decisions, utterances } = snapshot;
		const allowed = new Set<string>();
		for (const entry of entries) {
			if (Date.now() >= deadline) throw Error("台账读取超时");
			if (entry.recordType !== "decision_version") continue;
			const decision = decisions.get(entry.decisionId);
			const version = decision?.versions.find((v) => v.version === entry.version);
			if (!version || !decision) continue;
			// 历史/撤回决定仅按显式编号回查，状态标签不参与检索。
			if (
				(version.status !== "有效" || entry.version !== decision.currentVersion) &&
				!query.query.toLowerCase().includes(entry.decisionId.toLowerCase())
			)
				continue;
			if (version.quotes.some((q) => !q.verified || q.hidden)) continue;
			const refs = entry.quotes.map((q) => {
				if (q.source !== "utterance_index") return null;
				const u = findUtteranceByReference(utterances, q.utteranceId);
				const ref = u?.kanbanTask;
				if (!u || !ref || ref.workspaceId !== workspaceId || !ref.conversationSessionId) return null;
				const card = cards.find((c) => c.id === ref.taskId && c.createdAt === ref.taskCreatedAt);
				const session = sessions[ref.conversationSessionId];
				if (
					!card ||
					!session ||
					!doesConversationSessionBelongToTask(session, card.id) ||
					session.agentNativeConversationSessionIdentity?.nativeSessionId !== u.nativeSessionId
				)
					return null;
				return { card, sessionId: ref.conversationSessionId, messageId: u.messageId };
			});
			const source = refs[0];
			const timestamp = Date.parse(entry.recordedAt);
			if (!source || refs.some((ref) => !ref) || !Number.isFinite(timestamp)) continue;
			// 全部依据仍需核验，结果按首条引文的所属卡归类。
			if (!matchesTaskFilter(source.card.id, query.taskFilter)) continue;
			index ??= new TaskEvidenceIndex();
			index.replace(
				version.reference,
				source.card,
				source.sessionId,
				[
					{
						kind: "decision",
						decision: { reference: version.reference, status: version.status },
						text: [version.reference, version.content].join(" "),
						messageId: source.messageId,
						timestamp,
					},
				],
				version.reference,
			);
			allowed.add(version.reference);
		}
		if (index) {
			const scored = (hits: WorkspaceEvidence["hits"]) =>
				hits.map((hit, i) => ({
					...hit,
					score: hitRelevance(query.query, hit) / (61 + i),
				}));
			result.hits = [...scored(result.hits), ...scored(index.find(query, allowed))]
				.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || b.timestamp - a.timestamp)
				.slice(0, query.limit);
		}
	} catch {
		result.gaps.push("决定台账未能完整核验");
	} finally {
		index?.close();
	}
	return result;
}
