import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../core/api-contract";
import type { EvidenceQuery, WorkspaceEvidence } from "../core/task-evidence-search-contract";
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
import { evidenceRelevance, safeSlice, TaskEvidenceIndex } from "./task-evidence-index";

// 台账私有且可撤回。仅投影所有依据都仍能逐字核实并绑定到此工作区现存卡和会话的版本。
// 不传播原始台账、隐藏引文、跨工作区决定或未核验的外部来源。
export async function mergeWorkspaceDecisions(
	workspaceId: string,
	cards: readonly RuntimeBoardCard[],
	sessions: Record<string, RuntimeTaskSessionSummary>,
	query: EvidenceQuery,
	result: WorkspaceEvidence,
	deadline = Number.POSITIVE_INFINITY,
): Promise<WorkspaceEvidence> {
	let index: TaskEvidenceIndex | undefined;
	try {
		if (Date.now() >= deadline) throw Error("检索超时");
		const root = resolveUserIntentRecordsRootDirectory();
		const format = await readJsonFileIfPresent(recordsPaths.formatVersion(root));
		if (!format) return result;
		if (
			typeof format !== "object" ||
			!("formatVersion" in format) ||
			format.formatVersion !== USER_INTENT_RECORDS_FORMAT_VERSION
		)
			throw Error("未知台账格式");
		const changes = await readRecordLines(recordsPaths.decisionChanges(root));
		if (changes.unreadableLineCount) throw Error("台账记录不可读");
		if (!changes.records.length) return result;
		const { utterances, unreadableLineCount } = await loadUtteranceIndex(createRecordsStorage(root));
		if (unreadableLineCount) throw Error("原话记录不完整");
		const ledger = projectDecisionLedger(changes.records, utterances);
		if (ledger.skippedChangeRecordCount) throw Error("台账记录不完整");
		const allowed = new Set<string>();
		const statuses = new Map<string, string>();
		for (const raw of changes.records) {
			if (Date.now() >= deadline) throw Error("台账读取超时");
			const entry = decisionChangeRecordSchema.parse(raw);
			if (entry.recordType !== "decision_version") continue;
			const decision = ledger.decisions.find((d) => d.decisionId === entry.decisionId);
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
			index ??= new TaskEvidenceIndex();
			index.replace(
				version.reference,
				source.card,
				source.sessionId,
				[
					{
						kind: "decision",
						text: [version.reference, version.content].join(" "),
						messageId: source.messageId,
						timestamp,
					},
				],
				version.reference,
			);
			allowed.add(version.reference);
			statuses.set(
				JSON.stringify([source.sessionId, source.messageId, timestamp]),
				`${version.reference} · ${version.status}`,
			);
		}
		if (index) {
			const scored = (hits: WorkspaceEvidence["hits"]) =>
				hits.map((hit, i) => ({
					...hit,
					score: (hit.exact ? 1 : evidenceRelevance(query.query, hit.excerpt)) / (61 + i),
				}));
			const decisions = scored(index.find(query, allowed)).map((hit) => ({
				...hit,
				excerpt: safeSlice(
					[statuses.get(JSON.stringify([hit.sessionId, hit.messageId, hit.timestamp])), hit.excerpt].join(" · "),
					0,
					240,
				),
			}));
			result.hits = [...scored(result.hits), ...decisions]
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
