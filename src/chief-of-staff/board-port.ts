import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "deterministic-session-context-core/core";
import { openDatabase } from "../chair/grant";
import { type RuntimeBoardData, runtimeBoardDataSchema, taskMessageDraftSaveRequestSchema } from "../core/api-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { addTaskToColumn, updateTask } from "../core/task-board-mutations";
import { resolveTaskTitle } from "../core/task-title";
import { LockedFileSystem } from "../fs/locked-file-system";
import { TaskMessageDraftStore } from "../state/task-message-draft-store";
import {
	BROWSER_UTTERANCE_SCHEMA_VERSION,
	type BrowserRecord,
	collectBrowserRecord,
} from "../user-intent-records/browser-records";
import {
	answerCurrentDecision,
	loadDecisionLedger,
	parseDecisionReference,
	proposeDecision,
} from "../user-intent-records/decision-ledger";
import { containsQuotaPercentage, talksAboutQuotaRemainingStatus } from "../user-intent-records/quota-status-talk";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	readJsonFileIfPresent,
	writeJsonFileAtomic,
} from "../user-intent-records/records-storage";
import {
	declareTaskUtteranceQuoteDependencies,
	loadTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import {
	appendUtterances,
	loadUtteranceIndex,
	searchUtterances,
	sha256Hex,
} from "../user-intent-records/utterance-index";
import type { CardPort, Exchange, Opening } from "./conversation";
import { CHIEF_CONVERSATION_SCHEMA_VERSION, type Conversation, conversationSchema } from "./conversation";
import type { Hosting } from "./hosting";
import type { threadTransfer } from "./thread-transfer";
import { ownership, type Reservation } from "./topics";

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

export type { ChairReceipt, ChairRequest, LocalPort, Reading } from "../chair/protocol";
export async function trialStorage(root: string, instanceId: string, intentRoot: string, readOnly: boolean) {
	if (!instanceId.trim() || !intentRoot.trim()) throw new Error("缺少原话归属");
	const storage = createRecordsStorage(intentRoot);
	const records = await conversationStorage(root, instanceId, false, intentRoot, readOnly);
	return {
		...records,
		async current(reference: string) {
			const ref = parseDecisionReference(reference);
			if (!ref) return null;
			const index = await loadUtteranceIndex(storage);
			const ledger = await loadDecisionLedger(storage, index.utterances);
			if (index.unreadableLineCount || ledger.skippedChangeRecordCount) throw new Error("依据记录不完整");
			const view = answerCurrentDecision(ledger, ref.decisionId);
			if (
				!view ||
				view.decision.withdrawal ||
				view.current.reference !== reference ||
				view.current.status !== "有效" ||
				!safeForPreview(view.current.content)
			)
				return null;
			return view.current.content;
		},
		async typed(message: Exchange) {
			if (message.composed || !message.draftHistory || !message.browserSessionId || !safeForPreview(message.text))
				return false;
			const index = await loadUtteranceIndex(storage);
			if (index.unreadableLineCount) throw new Error("原话记录不完整");
			const expected = `${sha256Hex(JSON.stringify([instanceId, message.inputId]))}/1`;
			return index.utterances.some(
				(u) =>
					u.device === instanceId &&
					u.agent === "browser" &&
					u.nativeSessionId === sha256Hex(JSON.stringify([instanceId, message.browserSessionId])) &&
					u.messageId === expected &&
					!u.spans.length &&
					u.text === message.text,
			);
		},
	};
}
export async function previewStorage(
	root: string,
	instanceId = "preview",
	seedExample = true,
	intentRoot = join(root, "intent"),
) {
	return conversationStorage(root, instanceId, seedExample, intentRoot, false);
}
async function conversationStorage(
	root: string,
	instanceId: string,
	seedExample: boolean,
	intentRoot: string,
	readOnly: boolean,
) {
	const path = join(root, "conversation.json");
	const storage = createRecordsStorage(intentRoot);
	if (!readOnly) await ensureRecordsRoot(storage);
	const collect = (record: BrowserRecord) =>
		collectBrowserRecord(storage, record, {
			actor: "verified_browser",
			sessionId: record.browserSessionId,
			rejectText: (text) => !safeForPreview(text),
		});
	const sample = "周报只列需要我决定的事项。";
	const data = await readJsonFileIfPresent(path);
	// 合成来源只存在于全新体验目录。没有真实的任务或监控接入。
	if (!data && seedExample) {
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
	const state = conversationSchema.parse(data ?? { v: CHIEF_CONVERSATION_SCHEMA_VERSION, cursor: 0, messages: [] });
	const save = async (next: Conversation) => {
		if (readOnly) throw new Error("只读模式");
		await writeJsonFileAtomic(path, next);
	};
	if (!data && !readOnly) await save(state);
	const board: BoardPort = {
		async record(m) {
			if (readOnly || m.program) throw new Error("仅收录本人对话");
			await collect({
				v: BROWSER_UTTERANCE_SCHEMA_VERSION,
				instanceId,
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
			const gaps = seedExample ? ["仅有隔离体验记录，其他看板和监控未接入"] : [];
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
	onRoute?: (message: Exchange, discussion: string, signal: AbortSignal) => Promise<string | undefined>;
	readOnly?: boolean;
	recoverInputs?: (messages: Exchange[]) => Promise<void>;
	reserveInput?: (message: Exchange) => Promise<void>;
	opening: (messages: Exchange[]) => Promise<Opening>;
	record: (message: Exchange) => Promise<void>;
	search: (text: string) => Promise<{ text: string; at: string | null; id: string; source: string }[]>;
}

export {
	assertTranscriptInsideCodexHome,
	readNativeThreadRow,
	transferConversationDatabases,
} from "../codex-conversation-storage/codex-conversation-storage-migration";
export { withStoppedCodexNativeThreadWriterLock } from "../codex-conversation-storage/codex-native-thread-writer-lock";
export {
	assertCodexNativeTurnsCoverCapturedPaginatedHistory,
	copyCodexPaginatedHistoryReadDependencies,
	readCodexPaginatedHistoryLineage,
} from "../codex-conversation-storage/codex-paginated-history-lineage";
// 预览适配器只暴露原生驱动和浏览器入口所需的宿主能力。
export { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
export type { CodexAppServerRequestPort } from "../codex-native-session-protocol/codex-native-conversation-history";
export { readCodexConversationTurns } from "../codex-native-session-protocol/codex-native-conversation-history";
export {
	isKanbanWebUiPageLoadRequestOriginNonceBrowserSessionBound,
	issueKanbanWebUiPageLoadRequestOriginNonce,
} from "../inter-work-unit-relation-ledger/kanban-web-ui-page-load-request-origin-nonce-registry";
export { hasBrowserRequestOriginHeaders } from "../server/browser-request-origin-headers";

export const CHIEF_BACKLOG_SCHEMA_VERSION = 1;

const workspaceId = "preview";
function taskText(r: Reservation, refs: { utteranceId: string; quoteText: string }[]) {
	const b = r.history.at(-1);
	if (!b) throw new Error("未核对题面");
	const prompt = [
		`交接 ${r.id} · 修订 ${r.revision}。此前题面已撤销，以本版为准。`,
		...(r.excluded?.length
			? [`归属已更正，下列历史回合属于别的讨论，不得作为要求或依据：${r.excluded.join("、")}`]
			: []),
		"## 目标",
		b.goal,
		"## 观察",
		b.observations,
		"## 已定",
		b.decisions,
		"## 未定",
		b.pending,
		"## 已否决",
		b.rejected,
		"## 验收",
		b.acceptance,
		"## 原始讨论引文（仅供核对，按上面的修订执行）",
		...refs.map((q) => JSON.stringify(q)),
		"仅限隔离体验。实现细节可自行研究。遇到歧义、权限变化或外部操作先停下，通过原讨论回报。",
	].join("\n");
	if (!safeForPreview(prompt) || !safeForPreview(b.title)) throw new Error("交接材料不能转交");
	if (resolveTaskTitle(b.title, prompt) !== b.title) throw new Error("请核对卡片名称中的空格或标记");
	return { title: b.title, prompt };
}

// 专用隔离实例只开放 Backlog 的登记和修订，不注册真实项目，不暴露启动入口。
function backlog(
	root: string,
	r: Reservation,
	model: string,
	home: string,
	cwd: string,
	refs: { utteranceId: string; quoteText: string }[],
	checkOnly = false,
) {
	const db = openDatabase(join(localDirectory(root), "backlog.sqlite"), !checkOnly);
	try {
		db.exec("BEGIN IMMEDIATE");
		db.exec(
			"CREATE TABLE IF NOT EXISTS snapshot(id INTEGER PRIMARY KEY, version INTEGER NOT NULL, board TEXT NOT NULL); CREATE TABLE IF NOT EXISTS revisions(id TEXT NOT NULL, revision INTEGER NOT NULL, thread TEXT NOT NULL, task TEXT NOT NULL, created INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(id,revision))",
		);
		const row = db.prepare("SELECT version,board FROM snapshot WHERE id=1").get() as
			| { version: number; board: string }
			| undefined;
		if (row && row.version !== CHIEF_BACKLOG_SCHEMA_VERSION) throw new Error("未知的看板版本");
		let board: RuntimeBoardData = runtimeBoardDataSchema.parse(
			row ? JSON.parse(row.board) : { columns: [{ id: "backlog", title: "Backlog", cards: [] }] },
		);
		const prior = db.prepare("SELECT * FROM revisions WHERE id=? ORDER BY revision DESC LIMIT 1").get(r.id) as
			| { thread: string; task: string; created: number; fingerprint: string; revision: number }
			| undefined;
		const text = taskText(r, refs);
		const initialization = {
			sourceAgentId: "codex",
			sourceSessionId: r.subject.thread,
			sourceSessionReuseMode: "resume_existing_session",
			codexConversationStorageHomeDirectoryPath: home,
			sourceSessionWorkingDirectoryPath: cwd,
		} as const;
		const settings = {
			...text,
			baseRef: "main",
			worktreeMode: "branch",
			agentId: "codex",
			taskAgentSessionInitialization: initialization,
			startInPlanMode: true,
			taskAgentPermissionMode: "ask_for_every_tool_use",
			terminalAgentModelOverrideSettings: { agentId: "codex", modelId: model },
		} as const;
		const cards = board.columns.find((c) => c.id === "backlog")?.cards;
		if (!cards) throw new Error("缺少待办列");
		const matches = cards.filter(
			(c) => c.id === prior?.task || c.taskAgentSessionInitialization?.sourceSessionId === r.subject.thread,
		);
		const bound = matches[0];
		if (prior) {
			if (
				matches.length !== 1 ||
				!bound ||
				bound.createdAt !== prior.created ||
				prior.thread !== r.subject.thread ||
				bound.id !== prior.task ||
				(r.cardId && r.cardId !== prior.task) ||
				(r.createdAt && r.createdAt !== prior.created) ||
				sha256Hex(JSON.stringify(bound)) !== prior.fingerprint ||
				bound.taskAgentSessionInitialization?.codexConversationStorageHomeDirectoryPath !== home ||
				bound.taskAgentSessionInitialization.sourceSessionWorkingDirectoryPath !== cwd ||
				bound.terminalAgentModelOverrideSettings?.modelId !== model
			)
				throw new Error("卡、原生线程或设置已经变化");
			if (prior.revision === r.revision) {
				if (
					bound.prompt !== text.prompt ||
					bound.title !== text.title ||
					(checkOnly && r.fingerprint !== prior.fingerprint)
				)
					throw new Error("题面已变化");
				return { cardId: bound.id, createdAt: bound.createdAt, fingerprint: prior.fingerprint };
			}
			if (checkOnly || prior.revision + 1 !== r.revision || r.fingerprint !== prior.fingerprint)
				throw new Error("修订版本不匹配");
			board = updateTask(board, bound.id, settings).board;
		} else {
			if (matches.length || r.revision !== 1 || r.cardId || checkOnly) throw new Error("无法确认未启动状态");
			board = addTaskToColumn(board, "backlog", settings, randomUUID).board;
		}
		board = runtimeBoardDataSchema.parse(JSON.parse(JSON.stringify(board)));
		const card = board.columns
			.find((c) => c.id === "backlog")
			?.cards.find((c) => c.taskAgentSessionInitialization?.sourceSessionId === r.subject.thread);
		if (!card || card.title !== text.title || card.prompt !== text.prompt) throw new Error("卡片核验失败");
		const fingerprint = sha256Hex(JSON.stringify(card));
		db.prepare("INSERT OR REPLACE INTO snapshot VALUES(1,?,?)").run(
			CHIEF_BACKLOG_SCHEMA_VERSION,
			JSON.stringify(board),
		);
		db.prepare("INSERT INTO revisions VALUES(?,?,?,?,?,?)").run(
			r.id,
			r.revision,
			r.subject.thread,
			card.id,
			card.createdAt,
			fingerprint,
		);
		db.exec("COMMIT");
		return { cardId: card.id, createdAt: card.createdAt, fingerprint };
	} finally {
		db.close();
	}
}

export function isolatedCards(
	root: string,
	hosting: Hosting,
	native: ReturnType<typeof threadTransfer>,
	model: string,
): CardPort {
	return {
		recordFailure(change, save) {
			return hosting.registrar("本机", change)(localBoard, save);
		},
		async transfer(start, messages, change, persist) {
			const write = hosting.writer("本机", change);
			write(localBoard, () => true);
			let r = start;
			const storage = createRecordsStorage(join(root, "intent"));
			const index = await loadUtteranceIndex(storage);
			const owners = ownership(messages);
			const removed = new Set(messages.filter((m) => owners.get(m.inputId) !== r.subject.id).map((m) => m.inputId));
			const register = hosting.registrar("本机", change);
			const related = messages.filter((m) => m.topic?.id === r.subject.id);
			if (index.unreadableLineCount || related.some((m) => !m.turnId || m.inputStatus !== "completed"))
				throw new Error("讨论含不可移交的历史");
			const refs = messages
				.filter((m) => !removed.has(m.inputId))
				.map((m) => {
					const messageId = `${sha256Hex(JSON.stringify([workspaceId, m.inputId]))}/1`;
					const u = index.utterances.find(
						(u) => u.agent === "browser" && u.messageId === messageId && u.text === m.text,
					);
					if (!u || index.retractedUtteranceIds.has(u.utteranceId) || !safeForPreview(u.text))
						throw new Error("原话依据不全");
					return { utteranceId: u.utteranceId, quoteText: u.text };
				});
			if (!refs.length) throw new Error("没有可用引文");
			r = { ...r, excluded: related.filter((m) => removed.has(m.inputId)).map((m) => m.turnId ?? "") };
			taskText(r, refs);
			const previous = messages.find((m) => m.inputId === r.subject.id)?.handoff;
			const record = () => register(localBoard, () => persist(r));
			if (previous && previous.revision !== r.revision) {
				if (!previous.segment) throw new Error("缺少隔离目录");
				const home = join(native.destination(previous), previous.segment);
				await native.verify(previous, () =>
					write(localBoard, () => backlog(root, previous, model, home, native.cwd(previous), refs, true)),
				);
			}
			if (!previous || previous.revision !== r.revision) await record();
			if (r.phase === "reserved") {
				const copied = await native.copy(
					r,
					related.map((m) => m.turnId ?? ""),
				);
				r = { ...r, ...copied, phase: "copied" };
				await record();
			}
			if (!r.segment) throw new Error("缺少隔离目录");
			const home = join(native.destination(r), r.segment);
			const check = (read: boolean) =>
				native.verify(r, () => write(localBoard, () => backlog(root, r, model, home, native.cwd(r), refs, read)));
			const verifying = r.phase === "ready";
			const bound = await check(verifying);
			if (!verifying) {
				r = { ...r, ...bound, phase: "registering" };
				await record();
			}
			const task = { workspaceId, taskId: bound.cardId, taskCreatedAt: bound.createdAt };
			const existing = await loadTaskDecisionDependencies(storage);
			if (existing.skippedRecordCount) throw new Error("登记记录不完整");
			const pending = refs.filter(
				(q) =>
					!existing.quoteDependencies.some(
						(d) =>
							d.task.taskId === bound.cardId &&
							d.task.taskCreatedAt === bound.createdAt &&
							d.utteranceId === q.utteranceId &&
							d.quoteText === q.quoteText,
					),
			);
			if (verifying) {
				if (pending.length) throw new Error("登记记录不完整");
				await check(true);
				return;
			}
			if (pending.length) {
				await register(localBoard, () =>
					declareTaskUtteranceQuoteDependencies(storage, index.utterances, task, pending, (text) =>
						safeForPreview(text) ? null : "不适合转交",
					),
				);
			}
			let conflict = r.conflict ?? false;
			if (r.draft && !r.draftSaved && r.revision === 1) {
				const store = new TaskMessageDraftStore(
					join(root, "task-message-drafts.json"),
					await LockedFileSystem.forIsolatedTestDirectory(root),
				);
				const request = taskMessageDraftSaveRequestSchema.parse({
					key: {
						workspaceId,
						taskId: bound.cardId,
						taskCreatedAtEpochMs: bound.createdAt,
						conversationSessionId: bound.cardId,
					},
					expectedVersion: 0,
					saveId: r.id,
					content: { taskTitle: r.history.at(-1)?.title, text: r.draft, outgoingMessages: [], lastDispatch: null },
				});
				const saved = await register(localBoard, () => store.save(request));
				conflict =
					saved.status === "conflict" &&
					(saved.currentDocument?.lastSaveId !== r.id || saved.currentDocument.text !== r.draft);
				r = { ...r, draftSaved: true, conflict };
				await record();
			}
			await check(true);
			await register(localBoard, () => persist({ ...r, phase: "ready", failure: undefined, conflict }));
		},
	};
}

export {
	binding,
	CHIEF_HOSTING_SCHEMA_VERSION,
	credential,
	digest,
	openDatabase,
	privateDirectory,
	RoleAuthority,
} from "../chair/grant";

export const localBoard = "本地看板";
export const localDirectory = (root: string) => join(root, "targets", "0");
