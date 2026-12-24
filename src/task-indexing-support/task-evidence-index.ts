import Database from "better-sqlite3";
import { redactSecrets } from "deterministic-session-context-core/core";
import { classifyConversationTurnBoundaryMessage } from "../conversation-tree/conversation-turn-projection";
import type { RuntimeBoardCard, RuntimeTaskChatMessage } from "../core/api-contract";
import {
	isTaskLookupTextSafeForAgent,
	scanOutboundWorkingAgentPromptForQuotaLeakage,
} from "../core/quota-blind-prompt-egress-firewall";
import type { EvidenceHit, EvidenceQuery } from "../core/task-evidence-search-contract";
import {
	containsQuotaPercentage,
	containsQuotaStatusFragment,
	questionAndAnswerTalkAboutQuotaRemainingStatus,
	talksAboutQuotaRemainingStatus,
} from "../user-intent-records/quota-status-talk";
import { projectTaskSessionIntentMessages } from "./read-task-session-intent-material";

type Passage = Pick<EvidenceHit, "timestamp" | "kind" | "messageId"> & {
	text: string;
	decision?: { reference: string; status: string };
};
type Card = Pick<RuntimeBoardCard, "id" | "title" | "createdAt">;

export function extractSearchPassages(
	messages: RuntimeTaskChatMessage[],
	tools: boolean,
	inProgress: boolean,
): Passage[] {
	const eligible = messages.filter(
		(m) =>
			m.meta?.messageAuthorship !== "programmatic_injection" &&
			m.meta?.messageAuthorship !== "system_generated" &&
			m.role !== "reasoning" &&
			m.role !== "system",
	);
	const byId = new Map(eligible.map((m) => [m.id, m]));
	const entries: Passage[] = [];
	const used = new Set<string>();
	const projected = projectTaskSessionIntentMessages(eligible, inProgress);
	// 同一问答可能由两条消息承载，原始工具结果也可能与结构化问答并存。
	const questions = new Map<string, string[]>();
	const questionOf = new Map<string, string>();
	for (const item of projected) {
		if (!item.questionToolCallId) continue;
		questionOf.set(item.sourceMessageId, item.questionToolCallId);
		const parts = questions.get(item.questionToolCallId) ?? [];
		parts.push(item.text);
		questions.set(item.questionToolCallId, parts);
	}
	let pendingQuestion: string | undefined;
	let lastBoundary = -1;
	for (const [i, message] of eligible.entries()) {
		const meta = message.meta;
		const decision = meta?.structuredDecisionDisplay;
		const rejection = meta?.toolRejection;
		if (
			!decision &&
			(meta?.planLifecycle?.followupInstructionText || classifyConversationTurnBoundaryMessage(message))
		) {
			lastBoundary = i;
			pendingQuestion = undefined;
		}
		let callId = questionOf.get(message.id) || decision?.toolCallId || rejection?.toolCallId || meta?.toolCallId;
		if (decision) {
			callId ||= message.id;
			if (decision.decisionToolName === "ask_question") pendingQuestion = callId;
		} else if (
			!callId &&
			pendingQuestion &&
			meta?.toolRole === "result" &&
			/^A1\s*[:：]/m.test(message.content.trim())
		) {
			// Antigravity 已合并到结构化答案的无调用号结果不可再次作为普通工具输出。
			callId = pendingQuestion;
			pendingQuestion = undefined;
		}
		if (rejection) callId ||= message.id;
		if (!callId || !(decision || rejection || questions.has(callId))) continue;
		questionOf.set(message.id, callId);
		const parts = questions.get(callId) ?? [];
		parts.push(
			message.content,
			decision?.followupPromptExcerpt ?? "",
			rejection?.toolInputSummary ?? "",
			rejection?.reasonText ?? "",
		);
		for (const q of decision?.questions ?? []) {
			parts.push(
				q.header ?? "",
				q.questionText,
				...q.options.map((option) => option.label),
				...q.selectedOptionLabels,
				q.freeTextNote ?? "",
				q.rawAnswerText ?? "",
			);
		}
		questions.set(callId, parts);
	}
	const withheld = new Set<string>();
	for (const [callId, parts] of questions) {
		if (unsafeDecision(parts)) withheld.add(callId);
	}
	for (const item of projected) {
		const source = byId.get(item.sourceMessageId);
		if (!source || (item.kind === "user_prompt" && source.meta?.messageAuthorship === "agent_authored")) continue;
		used.add(source.id);
		const callId = questionOf.get(source.id);
		if (callId && withheld.has(callId)) continue;
		entries.push({ timestamp: source.createdAt, kind: item.kind, messageId: source.id, text: item.text });
	}
	for (const [i, m] of eligible.entries()) {
		const callId = questionOf.get(m.id);
		if (callId && withheld.has(callId)) continue;
		const add = (kind: Passage["kind"], text: string) =>
			entries.push({ timestamp: m.createdAt, kind, messageId: m.id, text });
		const meta = m.meta;
		const decision = meta?.userDecision;
		if (decision) {
			const question = [m.content, ...decision.options.map((option) => option.label)].join("\n");
			const selected = decision.options.find((option) => option.optionId === decision.resolvedOptionId);
			const outcome = decision.resolvedOutcome;
			const answer = [outcome, selected?.label, selected?.kind].filter(Boolean).join(" ");
			if (unsafeDecision([question, answer])) continue;
			add("user_question", question);
			if (outcome) {
				const denied = outcome !== "selected" || selected?.kind.startsWith("reject_");
				add(denied ? "rejection" : "user_question_answer", answer);
			}
			continue;
		}
		if (meta?.planLifecycle) {
			const plan = meta.planLifecycle;
			add(
				"plan",
				[plan.stage, plan.planText, plan.approvalEvidence, plan.followupInstructionText].filter(Boolean).join("\n"),
			);
		}
		if (meta?.toolRejection)
			add("rejection", ["拒绝", meta.toolRejection.toolName, meta.toolRejection.reasonText].join(" "));
		if (used.has(m.id) || callId) continue;
		if (
			m.role === "assistant" &&
			(meta?.assistantTier === "pre_decision_context" ||
				meta?.assistantTier === "mid_turn_substantive_analysis" ||
				(meta?.assistantTier === "turn_final_response" &&
					(!inProgress || i < lastBoundary || ["final", "final_answer"].includes(meta.nativeMessagePhase ?? ""))))
		)
			add(meta.assistantTier === "turn_final_response" ? "agent_turn_final_response" : "discussion", m.content);
		if (tools && m.role === "tool" && (meta?.toolRole === "result" || meta?.toolRole === "combined"))
			add("tool_output", m.content);
	}
	return entries;
}

function unsafeDecision(parts: string[]) {
	return questionAndAnswerTalkAboutQuotaRemainingStatus(parts) || !isEvidenceTextSafe(parts.join(" "));
}

function isEvidenceTextSafe(text: string) {
	return (
		isTaskLookupTextSafeForAgent(text) &&
		!containsQuotaPercentage(text) &&
		!talksAboutQuotaRemainingStatus(text.replace(/\s+/gu, " "))
	);
}

export function safeText(text: string): string {
	// 完整脱敏先于分段，避免拆散跨行凭据或结构化用量读数。
	const clean = redactSecrets(text).text;
	if (isEvidenceTextSafe(clean)) return clean;
	const scan = scanOutboundWorkingAgentPromptForQuotaLeakage(clean.replace(/\s+/gu, " "));
	if (scan.violations.some((v) => v.ruleId.endsWith("_payload"))) return "";
	// 单个换行可能拆开主题与读数。按完整语句和段落过滤，最后复核保留内容。
	return retainSafeFields(clean.split(/(?<=[。！？!?；;])|(?<=\.)\s+|\n{2,}/u), clean).join("\n");
}

/** 同组字段要联合核对，也要保留无关的独立内容。疑似拆开的百分比不单独展示。 */
export function retainSafeFields(fields: string[], combined = fields.join("\n")) {
	if (isEvidenceTextSafe(combined)) return fields;
	const containsReading = containsQuotaPercentage(combined);
	const kept = fields.map((part) =>
		isEvidenceTextSafe(part) && !(containsReading && /\d\s*[%％]/u.test(part)) ? part : "",
	);
	if (isEvidenceTextSafe(kept.join("\n"))) return kept;
	const neutral = kept.map((part) => (part && !containsQuotaStatusFragment(part) ? part : ""));
	return isEvidenceTextSafe(neutral.join("\n")) ? neutral : fields.map(() => "");
}

// 字面倒排只记三字组出现在哪个块中。首、中、尾取交集后还需回正文核对完整字面。
function literalPattern(needle: string) {
	const chars = Array.from(needle);
	if (chars.length < 3 || needle.includes("\0")) return null;
	const last = chars.length - 3;
	const groups = new Set([0, Math.floor(last / 2), last].map((i) => chars.slice(i, i + 3).join("")));
	return Array.from(groups, (group) => `"${group.replaceAll('"', '""')}"`).join(" AND ");
}
function* terms(text: string, query = false) {
	const words = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{Letter}\p{Number}])+/gu;
	for (const match of text.matchAll(words)) {
		const word = match[0];
		if (!/^\p{Script=Han}/u.test(word)) {
			yield { term: word.toLowerCase(), offset: match.index };
			continue;
		}
		let previous = "";
		let offset = match.index;
		for (const c of word) {
			if (previous) yield { term: previous + c, offset: offset - previous.length };
			// 正文保留单字供「锁 超时」一类查询使用。连续多字查询只用双字，避免单字噪声。
			if (!query || word === c) yield { term: c, offset };
			offset += c.length;
			previous = c;
		}
	}
}

function queryTerms(query: string) {
	return new Set(Array.from(terms(query, true), (t) => t.term));
}

export function evidenceRelevance(query: string, excerpt: string): number {
	const keys = queryTerms(query);
	if (!keys.size) return query && excerpt.includes(query) ? 1 : 0;
	const total = keys.size;
	for (const { term } of terms(excerpt)) keys.delete(term);
	return (total - keys.size) / total;
}

export function hitRelevance(query: string, hit: Pick<EvidenceHit, "kind" | "excerpt" | "exact">) {
	if (hit.exact) return 1;
	// 仅剔除台账给出的状态，保留可以显式检索的决定编号。
	const content =
		hit.kind === "decision" ? hit.excerpt.replace(/^(D-[a-z0-9]{4}@\d+) · [^·]+ · /u, "$1 ") : hit.excerpt;
	return evidenceRelevance(query, content);
}

export function safeSlice(text: string, start: number, length: number) {
	let end = start + length;
	if (/[\uDC00-\uDFFF]/u.test(text.charAt(start))) start++;
	if (/[\uDC00-\uDFFF]/u.test(text.charAt(end))) end--;
	return text.slice(start, end);
}

// 取能在同一摘录内覆盖最多不同查询词的窗口，避免开头偶然出现的常见词抢走定位。
function bestMatchOffset(body: string, keys: ReadonlySet<string>, window = 165) {
	const matches = Array.from(terms(body)).filter(({ term }) => keys.has(term));
	const counts = new Map<string, number>();
	let best = 0;
	let offset = 0;
	let left = 0;
	for (const match of matches) {
		counts.set(match.term, (counts.get(match.term) ?? 0) + 1);
		while (match.offset - matches[left].offset > window) {
			const old = matches[left++].term;
			const count = (counts.get(old) ?? 0) - 1;
			if (!count) counts.delete(old);
			else counts.set(old, count);
		}
		if (counts.size > best) {
			best = counts.size;
			offset = matches[left].offset;
		}
	}
	return offset;
}

// 工具输出量大，使用 SQLite 匿名临时库，连接关闭即回收。分块重叠覆盖最长查询，避免把整段工具输出传回调用方。
export class TaskEvidenceIndex {
	private readonly db: Database.Database;
	readonly revisions = new Map<string, string>();
	constructor(temporary = false) {
		this.db = new Database(temporary ? "" : ":memory:");
		this.db.exec(`
			CREATE TABLE passages(owner TEXT, body TEXT, source TEXT, overview INTEGER, occurred INTEGER);
			CREATE INDEX by_owner ON passages(owner);
			CREATE VIRTUAL TABLE evidence USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');
			CREATE VIRTUAL TABLE literals USING fts5(body, content='', contentless_delete=1,
				detail=none, tokenize='trigram case_sensitive 1');
			CREATE TRIGGER forget AFTER DELETE ON passages BEGIN
				DELETE FROM evidence WHERE rowid = old.rowid;
				DELETE FROM literals WHERE rowid = old.rowid;
			END;
		`);
	}
	close() {
		this.db.close();
	}
	get sizeBytes(): number {
		return (
			Number(this.db.pragma("page_count", { simple: true })) * Number(this.db.pragma("page_size", { simple: true }))
		);
	}
	remove(owner: string) {
		this.db.prepare("DELETE FROM passages WHERE owner=?").run(owner);
		this.revisions.delete(owner);
	}
	replace(owner: string, card: Card, sessionId: string | null, passages: Passage[], revision: string) {
		const write = this.db.prepare("INSERT INTO passages VALUES(?,?,?,?,?)");
		const index = this.db.prepare("INSERT INTO evidence(rowid,tokens) VALUES(?,?)");
		const literal = this.db.prepare("INSERT INTO literals(rowid,body) VALUES(?,?)");
		const title = safeSlice(safeText(card.title ?? ""), 0, 120);
		this.db.transaction(() => {
			if (this.revisions.has(owner)) this.db.prepare("DELETE FROM passages WHERE owner=?").run(owner);
			for (const { text, ...meta } of passages) {
				const body = safeText(text);
				const source = JSON.stringify({ ...meta, taskId: card.id, createdAt: card.createdAt, title, sessionId });
				for (let start = 0; start < body.length; start += 3582) {
					const part = safeSlice(body, start, 4096);
					const { lastInsertRowid } = write.run(
						owner,
						part,
						source,
						Number(meta.kind === "overview"),
						meta.timestamp,
					);
					literal.run(lastInsertRowid, part.toLowerCase());
					index.run(lastInsertRowid, Array.from(terms(part), (t) => t.term).join(" "));
					if (start + 4096 >= body.length) break;
				}
			}
		})();
		this.revisions.set(owner, revision);
	}
	find({ query, limit, includeToolOutput, taskFilter }: EvidenceQuery, allowed: ReadonlySet<string>): EvidenceHit[] {
		if (!allowed.size) return [];
		// 热库可包含其他卡。单卡检索先在 SQLite 限定来源，尤其不要把短符号查询退化成全库正文回读。
		const filterByOwner = taskFilter?.mode === "only";
		const scope = filterByOwner ? " AND owner IN (SELECT value FROM json_each(?))" : "";
		const params = filterByOwner ? [JSON.stringify([...allowed])] : [];
		const keys = queryTerms(query);
		const pattern = Array.from(keys)
			.map((k) => `"${k}"`)
			.join(" OR ");
		const needle = query.toLowerCase();
		// 每个来源先选最佳摘录。相同消息的多块与同卡的标题、正文不能靠最短一块抢占名额。
		const candidates = new Map<string, { hit: EvidenceHit; relevance: number }>();
		const shortWord = /^[a-z0-9]{1,3}$/u.test(needle);
		const pool = Math.max(48, limit * 8);
		const search = (exact: boolean) =>
			this.db.prepare(`SELECT owner,source,body,${exact ? "-1.0 AS rank" : "rank"} FROM evidence
			JOIN passages ON passages.rowid=evidence.rowid WHERE evidence MATCH ? ${scope} ORDER BY overview, ${exact ? "occurred DESC" : "rank"}`);
		const collect = (results: Iterable<unknown>, exact: boolean) => {
			const rows = results as Iterable<{
				owner: string;
				source: string;
				body: string;
				rank: number;
			}>;
			for (const row of rows) {
				if (!allowed.has(row.owner)) continue;
				const {
					decision,
					...source
				}: Omit<EvidenceHit, "excerpt" | "score" | "exact"> & Pick<Passage, "decision"> = JSON.parse(row.source);
				if (source.kind === "tool_output" && !includeToolOutput) continue;
				const label = decision ? `${decision.reference} · ${decision.status} · ` : "";
				const budget = 240 - label.length;
				const position = shortWord
					? (Array.from(terms(row.body)).find((t) => t.term === needle)?.offset ?? -1)
					: exact
						? row.body.toLowerCase().indexOf(needle)
						: bestMatchOffset(row.body, keys, budget - 75);
				if (position < 0) continue;
				const margin = exact ? Math.min(65, Math.max(0, budget - needle.length)) : 65;
				let excerpt = safeSlice(row.body, Math.max(0, position - margin), budget);
				const relevance = exact ? 1 : evidenceRelevance(query, excerpt);
				if (decision) {
					const prefix = `${decision.reference} `;
					if (excerpt.startsWith(prefix)) excerpt = excerpt.slice(prefix.length);
					excerpt = label + excerpt;
				}
				const hit = { ...source, exact, score: -row.rank, excerpt };
				const key = row.source;
				const prior = candidates.get(key);
				if (
					!prior ||
					(prior.hit.exact === exact &&
						(relevance > prior.relevance ||
							(relevance === prior.relevance &&
								prior.hit.excerpt.length < 30 &&
								excerpt.length > prior.hit.excerpt.length)))
				)
					candidates.set(key, { hit, relevance });
				if (candidates.size >= pool) break;
			}
		};
		const literal = literalPattern(needle);
		if (shortWord || /^\p{Script=Han}{1,2}$/u.test(needle)) {
			// 短英文与数字必须是独立词，避免查询 AI 却被 main 淹没。汉字单字和双字也走倒排。
			collect(search(true).iterate(pattern, ...params), true);
		} else {
			const match = literal ? "rowid IN (SELECT rowid FROM literals WHERE literals MATCH ?)" : "1";
			const select = this.db.prepare(
				`SELECT owner,source,body,-1.0 AS rank FROM passages WHERE ${match}${scope} ORDER BY overview, occurred DESC`,
			);
			const rows = literal ? select.iterate(literal, ...params) : select.iterate(...params);
			collect(rows, true);
			if (pattern && candidates.size < limit) collect(search(false).iterate(pattern, ...params), false);
		}
		const hits: EvidenceHit[] = [];
		const seen = new Set<string>();
		const sorted = [...candidates.values()].sort(
			(a, b) =>
				Number(b.hit.exact) - Number(a.hit.exact) ||
				b.relevance - a.relevance ||
				Number(a.hit.kind === "overview") - Number(b.hit.kind === "overview") ||
				b.hit.score - a.hit.score ||
				b.hit.timestamp - a.hit.timestamp,
		);
		for (const { hit } of sorted) {
			const key = JSON.stringify([hit.taskId, hit.kind, hit.excerpt]);
			if (seen.has(key)) continue;
			seen.add(key);
			hits.push(hit);
			if (hits.length === limit) break;
		}
		return hits;
	}
}
