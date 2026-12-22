import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "deterministic-session-context-core/core";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	BROWSER_UTTERANCE_SCHEMA_VERSION,
	type BrowserRecord,
	collectBrowserRecord,
} from "../user-intent-records/browser-records";
import { answerCurrentDecision, loadDecisionLedger, proposeDecision } from "../user-intent-records/decision-ledger";
import { containsQuotaPercentage, talksAboutQuotaRemainingStatus } from "../user-intent-records/quota-status-talk";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	readJsonFileIfPresent,
	writeJsonFileAtomic,
} from "../user-intent-records/records-storage";
import {
	appendUtterances,
	loadUtteranceIndex,
	searchUtterances,
	sha256Hex,
} from "../user-intent-records/utterance-index";
import type { Exchange, Opening } from "./conversation";
import { type Conversation, conversationSchema } from "./conversation";

export function safeForPreview(text: string) {
	return (
		!containsQuotaPercentage(text) &&
		scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed &&
		scanOutboundWorkingAgentPromptForQuotaLeakage(text.replace(/\s+/gu, " ")).allowed &&
		!talksAboutQuotaRemainingStatus(text.replace(/\s+/gu, " ")) &&
		!talksAboutQuotaRemainingStatus(text) &&
		redactSecrets(text).text === text
	);
}

export async function previewStorage(root: string) {
	const path = join(root, "conversation.json");
	const storage = createRecordsStorage(join(root, "intent"));
	await ensureRecordsRoot(storage);
	const collect = (record: BrowserRecord) =>
		collectBrowserRecord(storage, record, {
			actor: "verified_browser",
			sessionId: record.browserSessionId,
			rejectText: (text) => !safeForPreview(text),
		});
	const sample = "周报只列需要我决定的事项。";
	const data = await readJsonFileIfPresent(path);
	// 合成来源只存在于全新体验目录。没有真实的任务或监控接入。
	if (!data) {
		const source = join(root, "synthetic-example.txt");
		const at = new Date(Date.UTC(2026, 0, 12)).toISOString();
		const before = await loadUtteranceIndex(storage);
		if (!before.utterances.length && !before.retractedUtteranceIds.size && !before.unreadableLineCount) {
			await writeFile(source, sample, { mode: 0o600 });
			await appendUtterances(storage, [
				{
					v: 1,
					recordType: "utterance",
					device: "合成样例",
					agent: "example",
					nativeSessionId: "example",
					messageId: "weekly",
					utteranceId: "example:example#weekly",
					dedupKey: "example#weekly",
					utteredAt: at,
					kind: "typed",
					channel: "kanban_page_message",
					text: sample,
					textSha256: sha256Hex(sample),
					spans: [],
					question: null,
					kanbanTask: null,
					transcript: { path: source, startLine: 1 },
					redactionPolicyVersion: "fixture",
					classifierVersion: 1,
					collectedAt: at,
				},
			]);
		}
		const index = await loadUtteranceIndex(storage);
		const ledger = await loadDecisionLedger(storage, index.utterances);
		const fixture = index.utterances.find((u) => u.utteranceId === "example:example#weekly" && u.text === sample);
		if (!fixture || index.unreadableLineCount || ledger.skippedChangeRecordCount) throw new Error("体验样例不可读");
		if (!ledger.decisions.length)
			await proposeDecision(storage, index.utterances, {
				content: sample,
				strength: "stated_on_its_own",
				quotes: [{ source: "utterance_index", utteranceId: fixture.utteranceId, quoteText: sample }],
				recordedBy: null,
			});
	}
	const state = conversationSchema.parse(data ?? { v: 1, cursor: 0, messages: [] });
	const save = (next: Conversation) => writeJsonFileAtomic(path, next);
	if (!data) await save(state);
	const board: BoardPort = {
		async record(m) {
			await collect({
				v: BROWSER_UTTERANCE_SCHEMA_VERSION,
				instanceId: "preview",
				recordId: m.inputId,
				browserSessionId: m.browserSessionId,
				recordedAt: m.recordedAt,
				channel: "conversation",
				kind: "message",
				entries: [{ text: m.text, composed: m.composed }],
			});
		},
		async search(text) {
			const index = await loadUtteranceIndex(storage);
			if (index.unreadableLineCount) throw new Error("记录未读全");
			return searchUtterances(index.utterances, { keywords: [text] })
				.filter((u) => safeForPreview(u.text))
				.slice(0, 20)
				.map((u) => ({ text: u.text, at: u.utteredAt, id: u.messageId, source: `${u.device} · ${u.channel}` }));
		},
		async opening(messages) {
			const index = await loadUtteranceIndex(storage);
			const ledger = await loadDecisionLedger(storage, index.utterances);
			const gaps = ["仅有隔离体验记录，其他看板和监控未接入"];
			const incomplete = !!(index.unreadableLineCount || ledger.skippedChangeRecordCount);
			if (incomplete) gaps.push("部分记录不可读，决定暂不引用");
			const decisions = incomplete
				? []
				: ledger.decisions.flatMap((d) => {
						const current = answerCurrentDecision(ledger, d.decisionId)?.current;
						if (!current || !safeForPreview(current.content)) return [];
						const quote = current.quotes.find((q) => q.verified && !q.hidden && safeForPreview(q.quoteText));
						return quote
							? [
									{
										reference: current.reference,
										status: d.withdrawal ? "已撤回" : current.status,
										content: current.content,
										quote: quote.quoteText,
										source: quote.sourceQuote,
										date: current.recordedAt.slice(0, 10),
									},
								]
							: [];
					});
			decisions.sort((a, b) => b.date.localeCompare(a.date) || a.reference.localeCompare(b.reference));
			let length = 0;
			const shown = decisions.filter((d) => {
				length += JSON.stringify(d).length;
				return length <= 1200;
			});
			if (shown.length !== decisions.length)
				gaps.push(`未展开的决定 ${decisions.length - shown.length} 条，可查原话`);
			const unresolved = messages.filter((m) => m.inputStatus === "unknown" || m.inputStatus === "timed_out").length;
			const notRecorded = messages.filter((m) => m.inputStatus === "not_recorded").length;
			const notes = [
				unresolved ? `${unresolved} 条结果未知，未重发` : "",
				notRecorded ? `${notRecorded} 条原话未能保存` : "",
			].filter(Boolean);
			return {
				longTerm: "尚无已确认的长期偏好",
				decisions: shown,
				asOf: new Date().toISOString(),
				gaps,
				shortTerm: notes.join("。") || "尚未接入在途任务",
			};
		},
	};
	return { state, save, board };
}

export interface BoardPort {
	opening: (messages: Exchange[]) => Promise<Opening>;
	record: (message: Exchange) => Promise<void>;
	search: (text: string) => Promise<{ text: string; at: string | null; id: string; source: string }[]>;
}

// 预览适配器只暴露原生驱动和浏览器入口所需的宿主能力。
export { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
export type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
export {
	isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound,
	issueKanbanWebUiPageLoadRequestOriginNonce,
} from "../inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
export { hasBrowserRequestOriginHeaders } from "../server/browser-request-origin-headers";
