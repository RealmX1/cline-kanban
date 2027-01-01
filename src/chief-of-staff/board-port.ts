import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "deterministic-session-context-core/core";
import { openDatabase } from "../chair/grant";
import { RUNTIME_AGENT_CATALOG } from "../core/agent-catalog";
import {
	type RuntimeBoardData,
	type RuntimeTaskSessionSummary,
	runtimeBoardDataSchema,
	taskMessageDraftSaveRequestSchema,
} from "../core/api-contract";
import {
	isTaskLookupTextSafeForAgent,
	scanOutboundWorkingAgentPromptForQuotaLeakage,
} from "../core/quota-blind-prompt-egress-firewall";
import { resolveSessionFacets } from "../core/session-activity";
import { addTaskToColumn, updateTask } from "../core/task-board-mutations";
import { TASK_CLOSURE_OUTCOME_LABELS } from "../core/task-closure-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { resolveTaskTitle } from "../core/task-title";
import { LockedFileSystem } from "../fs/locked-file-system";
import { readKanbanInstanceIdentitiesForRelationPresentation } from "../peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { TaskMessageDraftStore } from "../state/task-message-draft-store";
import { readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import {
	BROWSER_UTTERANCE_SCHEMA_VERSION,
	type BrowserRecord,
	collectBrowserRecord,
} from "../user-intent-records/browser-records";
import {
	answerCurrentDecision,
	type DecisionQuote,
	decisionChangeRecordSchema,
	formatDecisionReference,
	loadDecisionLedger,
	parseDecisionReference,
	projectDecisionLedger,
	proposeDecision,
	type VerifiedQuoteView,
} from "../user-intent-records/decision-ledger";
import { containsQuotaPercentage, talksAboutQuotaRemainingStatus } from "../user-intent-records/quota-status-talk";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	type RecordsStorage,
	readJsonFileIfPresent,
	readRecordLines,
	recordsPaths,
	writeJsonFileAtomic,
} from "../user-intent-records/records-storage";
import {
	declareTaskUtteranceQuoteDependencies,
	loadTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import { readUtteranceCoverage } from "../user-intent-records/utterance-collector";
import {
	appendUtterances,
	findUtteranceByReference,
	isUtteranceWithheldFromOutput,
	loadUtteranceIndex,
	searchUtterances,
	sha256Hex,
	type UtteranceRecord,
	userWrittenWholeText,
	verifyQuoteAgainstUtterance,
} from "../user-intent-records/utterance-index";
import {
	AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES,
	deviceScopeForUtterances,
} from "../user-intent-records/utterance-scope";
import type { CardPort, Exchange, Opening } from "./conversation";
import { type Conversation, conversationSchema, questionOnlyReason } from "./conversation";
import type { Hosting } from "./hosting";
import {
	type Card,
	displayReport,
	type LookupInput,
	type LookupProject,
	type LookupRecords,
	type LookupReport,
	type LookupSource,
	noteFiltered,
	queryReport,
	when,
} from "./lookup";
import { hasLocalPath, maskLocalPaths } from "./lookup-path";
import { evidenceNote, uniqueSentence } from "./lookup-quote";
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

// 仅由实际运行时注入。网页类型图和模型子进程不加载部署或待办存储。
type CardIdentity = { taskId: string; taskCreatedAt: number };
export interface CardFacts {
	releases(
		project: LookupProject,
		cards: readonly (CardIdentity & { workspacePath?: string })[],
	): Promise<ReadonlyMap<string, NonNullable<Card["release"]>>>;
	waiting(
		project: LookupProject,
		cards: readonly (CardIdentity & { session: RuntimeTaskSessionSummary })[],
	): Promise<ReadonlyMap<string, { text: string; fields: string[] }>>;
}
export async function trialStorage(
	root: string,
	instanceId: string,
	intentRoot: string,
	readOnly: boolean,
	additionalSources?: ReadonlyMap<string, LookupSource>,
	facts?: CardFacts,
) {
	if (!instanceId.trim() || !intentRoot.trim()) throw new Error("缺少原话归属");
	const sources = new Map(additionalSources);
	for (const id of sources.keys()) {
		if (!id.trim() || id.trim() !== id || id === instanceId)
			throw new Error("查询来源缺少明确的所属实例或与已有来源重复");
	}
	if (instanceId.trim() !== instanceId) throw new Error("原话所属实例不符");
	const storage = createRecordsStorage(intentRoot);
	const records = await conversationStorage(root, instanceId, false, intentRoot, readOnly);
	sources.set(instanceId, (input) => readLookupFacts(storage, instanceId, input, facts));
	const lookupReport = async (input: LookupInput): Promise<LookupReport> => {
		if (!permitted([input.text, ...input.terms])) return { answer: "查询内容无法安全展示，请换用简短的业务关键词。" };
		return queryReport(sources, input.instanceId === instanceId ? input : { ...input, pick: undefined }, {
			catalog: safeLookupCatalog,
			reply: safeLookupReply,
		});
	};
	return {
		...records,
		lookupReport,
		async lookup(input: LookupInput) {
			return displayReport(await lookupReport(input));
		},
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
			if (
				questionOnlyReason(message) ||
				message.composed ||
				!message.draftHistory ||
				!message.browserSessionId ||
				!safeForPreview(message.text)
			)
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
	const state = conversationSchema.parse(data ?? { v: 7, cursor: 0, messages: [] });
	for (const message of state.messages) {
		if (message.pendingChange && !safeLookupReply(message.pendingChange.proposal)) {
			delete message.pendingChange;
			message.reply = "这条待确认内容暂不可展示，请核对原要求。";
		}
		if (message.lookup && message.reply && !safeLookupReply(message.reply)) {
			message.reply = "这条查证结果暂不可展示，请重新查询";
			delete message.lookupMaterials;
		}
		if (message.lookupMaterials) message.lookupMaterials = message.lookupMaterials.filter(safeLookupReply);
	}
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
				...(m.openedFromInstanceId ? { openedFromInstanceId: m.openedFromInstanceId } : {}),
				recordedAt: m.recordedAt,
				channel: "conversation",
				kind: "message",
				entries: [
					m.voice
						? {
								text: m.text,
								voice: true,
								composed:
									m.voice.composed ||
									!m.draftHistory ||
									m.draftHistory.pasted ||
									m.draftHistory.dropped ||
									m.draftHistory.programmatic ||
									["pasted", "template", "mixed", "composed", "unknown"].includes(
										m.inputEvidence ?? "unknown",
									),
							}
						: { text: m.text, composed: m.composed },
				],
			});
		},
		async search(text) {
			const { index, hidden, incomplete } = await readSources(storage);
			if (incomplete) throw new Error("记录未读全");
			return searchUtterances(index.utterances, { keywords: [text] })
				.filter((u) => !hidden.has(u.utteranceId) && safeForPreview(u.text))
				.slice(0, 20)
				.map((u) => ({
					text: maskLocalPaths(u.text),
					at: u.utteredAt,
					id: u.messageId,
					source: `${u.device} · ${u.channel}`,
				}));
		},
		async opening(messages) {
			const { index, ledger, sources, hidden, incomplete } = await readSources(storage);
			const gaps = seedExample ? ["仅有隔离体验记录，其他看板和监控未接入"] : [];
			if (incomplete) gaps.push("部分记录不可读，决定暂不引用");
			const decisions = incomplete
				? []
				: ledger.decisions.flatMap((d) => {
						const current = answerCurrentDecision(ledger, d.decisionId)?.current;
						if (!current || current.quotes.some((q) => q.hidden)) return [];
						const content = maskLocalPaths(current.content);
						const readable = current.quotes.flatMap((q, i) => {
							const ref = sources.get(current.reference)?.[i];
							if (
								!q.verified ||
								q.hidden ||
								ref?.source !== "utterance_index" ||
								!permitted([q.quoteText, current.content], (s) => s.length <= 24000 && safeMaterial(s))
							)
								return [];
							const u = findUtteranceByReference(index.utterances, ref.utteranceId);
							if (!u || (hidden.has(u.utteranceId) && !safeUtterance(u))) return [];
							const display = maskedQuote(u, q.quoteText, hidden.get(u.utteranceId), current.content);
							const quote = display?.text;
							if (!quote || !permitted([quote, content])) return [];
							return [
								{
									quote,
									at: u.utteredAt,
									excerpt: display?.excerpt,
									note: evidenceNote({
										text: quote,
										registeredPaste: display?.registeredPaste,
										excerpt: display?.excerpt,
										composed: q.grade !== "typed",
									}),
									selected: q.selectedOptions?.includes(current.content),
								},
							];
						});
						if (readable.length !== current.quotes.length) return [];
						const chosen = readable.find((q) => q.selected) ?? readable[0];
						if (!chosen) return [];
						return [
							{
								reference: current.reference,
								status: d.withdrawal ? "已撤回" : current.status,
								content,
								quote: chosen.quote,
								source: `${when(chosen.at)} ${chosen.excerpt ? "（节选）" : ""}「${chosen.quote}」${chosen.note}`,
								date: when(current.recordedAt).slice(0, 10),
							},
						];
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
	choiceResults?: (messages: Exchange[]) => Promise<ReadonlyMap<string, string> | undefined>;
	onRoute?: (
		message: Exchange,
		discussion: string,
		signal: AbortSignal,
	) => Promise<
		| string
		| {
				outsideTrial?: { revision: string };
				answer?: string;
				lookup?: boolean;
				lookupMaterials?: string[];
				mixedQuestion?: boolean;
				pendingChange?: Exchange["pendingChange"];
		  }
		| undefined
	>;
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

/** 查询结果会保留在对话中。生成前逐项检查，输出和重读时再对整段复查。 */
function safeMaterial(text: string) {
	const check = (value: string) => isTaskLookupTextSafeForAgent(value) && safeForPreview(value);
	if (!check(text)) return false;
	// 先检查完整来源，再允许节选。分隔在多个词或字段里的信息也要识别。
	const compact = text.replace(/\s+/gu, "");
	return compact === text || check(compact);
}
export function safeLookupReply(text: string): boolean {
	return text.length <= 24000 && safeLookupCatalog(text);
}

export function safeLookupCatalog(text: string): boolean {
	return !hasLocalPath(text) && safeMaterial(text);
}

function permitted(fields: string[], check = safeLookupReply) {
	return fields.every(check) && (fields.length < 2 || (check(fields.join("\n")) && check(fields.join(""))));
}

/** 范围仅用于查证。有显示名就用显示名，不把内部实例编号、诊断内容带入回答。 */
async function describeDeviceScope(records: LookupRecords) {
	const names = AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES.map(
		(id) => RUNTIME_AGENT_CATALOG.find((a) => a.id === id)?.label ?? id,
	);
	records.gaps.add(`只收录看板登记或手动指定的 ${names.join("、")} 会话。其他类型和未指定的看板外会话未收录。`);
	const identities = await readKanbanInstanceIdentitiesForRelationPresentation().catch(() => null);
	if (!identities) {
		records.gaps.add("收录范围仅本机，其他设备未收录，设备名称暂时无法核实。");
		return;
	}
	const { localDevice, otherDevices } = deviceScopeForUtterances(identities);
	const nameVisible = (name: string) =>
		!!name.trim() &&
		name.length <= 80 &&
		!/[\p{C}<>]/u.test(name) &&
		!identities.displayNameByPersistentKanbanInstanceId.has(name) &&
		safeLookupReply(name);
	const others = [...new Set(otherDevices.filter(nameVisible))];
	const local = nameVisible(localDevice) ? `（${localDevice}）` : "";
	const list = others.join("、");
	const hint = `${list} 的会话未收录，建议去相应设备的看板上查。`;
	if (list && safeLookupReply(hint)) {
		records.deviceHint = hint;
		records.uncollectedDevices = others;
	}
	const line = `收录范围仅本机${local}，其他设备均未收录${records.deviceHint ? `（包括 ${list}）` : ""}。`;
	records.gaps.add(safeLookupReply(line) ? line : "收录范围仅本机，其他设备均未收录。");
}

/** 覆盖文件是收录器的最近观察。只投影已知类别和数量，原始错误可能含本机路径和会话号。 */
function describeCoverage(coverage: Awaited<ReturnType<typeof readUtteranceCoverage>> | null, records: LookupRecords) {
	if (!coverage?.lastRun) records.gaps.add("没有本机转录的收录进度，无法判断哪些会话已收齐。");
	if (!coverage) return;
	const counts = new Map<string, number>();
	let pending = 0,
		unknown = 0;
	for (const s of Object.values(coverage.sessions)) {
		for (const count of [
			s?.excludedCounts?.origin_unknown,
			s?.excludedCounts?.origin_unknown_before_delivery_registry,
		])
			if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) unknown += count;
		if (s?.status === "collected" && !s.needsRecheck) continue;
		const agent = RUNTIME_AGENT_CATALOG.find((a) => a.id === s?.agent)?.label ?? "未识别类型的";
		const kind = s?.taskId ? "任务会话" : s?.workspaceId ? "项目会话" : "其他会话";
		const reason =
			s?.status === "collected"
				? "建卡人未核实，首条输入待复查"
				: s?.status === "unreadable"
					? "转录不可读"
					: s?.status === "delivery_registry_unreadable"
						? "投递登记不可读，无法区分本人输入"
						: s?.status === "unsupported_agent"
							? AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES.includes(s.agent)
								? "已支持，待重新收录"
								: "尚不支持收录"
							: s?.status === "not_caught_up"
								? "尚未处理完"
								: "收录状态未知";
		if (s?.status === "not_caught_up") pending++;
		const key = `${agent} ${kind}（${reason}）`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	if (unknown) records.gaps.add(`按会话统计有 ${unknown} 条输入来源不明，可能含分叉副本，不能认定为本人输入。`);
	if (counts.size) records.gaps.add(`收录缺口包括${[...counts].map(([key, n]) => `${key} ${n} 个`).join("、")}。`);
	if (coverage.lastRun && !coverage.lastRun.caughtUp && (!pending || coverage.lastRun.sessionsNotCaughtUp > pending))
		records.gaps.add("本机转录尚未收齐，另有会话的类型无法核实。");
	const at = coverage.lastRun?.finishedAt;
	if (typeof at === "string" && Number.isFinite(Date.parse(at))) records.coverage = new Date(at).toISOString();
}

export async function readLookupFacts(
	storage: RecordsStorage,
	instance: string,
	input: LookupInput,
	facts?: CardFacts,
): Promise<LookupRecords> {
	if (!instance.trim() || input.instanceId !== instance || (input.task && input.task.instanceId !== instance))
		throw new Error("查询所属实例不符");
	const checked = input.task
		? `所选项目的本机看板、交回与部署记录${input.progress ? "和最近试用回报" : ""}。未查其他项目的卡`
		: "未指定项目，未查卡片和部署记录";
	const scope = `本机原话索引、决定版本与撤回记录。${checked}。`;
	const records: LookupRecords = { instanceId: instance, scope, words: [], decisions: [], cards: [], gaps: new Set() };
	const gaps = records.gaps;
	const coverage = await readUtteranceCoverage(storage).catch(() => null);
	const cockpit = input.cockpit;
	describeCoverage(coverage, records);
	if (cockpit?.status !== "caught_up")
		gaps.add(
			cockpit?.status === "blocked"
				? "驾驶舱记录补读遇到阻塞。"
				: cockpit?.status === "busy"
					? "驾驶舱记录正在补读。"
					: cockpit?.status === "unreadable"
						? "驾驶舱补读进度不可读。"
						: "驾驶舱记录尚未补齐或缺少补读进度。",
		);
	if (typeof cockpit?.checkedAt === "string" && Number.isFinite(Date.parse(cockpit.checkedAt)))
		records.cockpit = new Date(cockpit.checkedAt).toISOString();
	// 两个来源只填各自的记录。一个读取失败不能抹掉另一个已经核实的事实。
	await Promise.all([
		describeDeviceScope(records),
		readMemory(storage, instance, input, records).catch(() => {
			records.words = [];
			records.decisions = [];
			gaps.add("本机原话或决定记录未读全，暂不引用。");
		}),
		input.task &&
			readCards(input, records, facts).catch(() => {
				records.cards = [];
				gaps.add("所选项目的本机看板快照不可读，进展和交付结果未知。");
			}),
	]);
	return records;
}

async function readSources(storage: RecordsStorage) {
	const index = await loadUtteranceIndex(storage);
	const changes = await readRecordLines(recordsPaths.decisionChanges(storage.rootDirectory));
	const ledger = projectDecisionLedger(changes.records, index.utterances);
	const incomplete = !!(index.unreadableLineCount || changes.unreadableLineCount || ledger.skippedChangeRecordCount);
	const sources = new Map<string, DecisionQuote[]>();
	const hidden = new Map<string, string[]>();
	const citedByDecision = new Set<string>();
	for (const raw of incomplete ? [] : changes.records) {
		const r = decisionChangeRecordSchema.parse(raw);
		const quotes = r.recordType === "decision_version" ? r.quotes : [r.quote];
		for (const q of quotes) {
			if (q.source === "utterance_index") {
				const u = findUtteranceByReference(index.utterances, q.utteranceId);
				if (u) {
					citedByDecision.add(u.utteranceId);
					if (q.hidden) hidden.set(u.utteranceId, [...(hidden.get(u.utteranceId) ?? []), q.quoteText]);
				}
			}
		}
		if (r.recordType === "decision_withdrawal") sources.set(r.decisionId, quotes);
		if (r.recordType === "decision_version") sources.set(formatDecisionReference(r), quotes);
	}
	return { index, ledger, sources, hidden, citedByDecision, incomplete };
}

// 同一原话可能对应多个版本。隐藏片段可能重复，须排除所有位置；位置不明时不局部放行。
function disjoint(source: string, visible: string, hidden: string) {
	if (!visible || !hidden) return false;
	let a = source.indexOf(visible),
		b = source.indexOf(hidden);
	if (b < 0 || visible.includes(hidden) || hidden.includes(visible)) return false;
	while (a >= 0 && b >= 0) {
		if (a + visible.length <= b) a = source.indexOf(visible, a + 1);
		else if (b + hidden.length <= a) b = source.indexOf(hidden, b + 1);
		else return false;
	}
	return true;
}

// 归纳未必在原文中有完整位置。只要复用了隐藏片段中未由可见引文独立证明的连续文字，宁可不展示。
// 统一大小写、全半角并忽略标点，避免仅删改标点就重新暴露原文；不靠单个常用字判断重叠。
function privateSummary(source: string, content: string, quote: string, secret: string) {
	if (!disjoint(source, content, secret)) return true;
	if (source.includes(content)) return false;
	const normalize = (s: string) =>
		s
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[^\p{L}\p{N}]/gu, "");
	const pairs = (text: string) => {
		const letters = [...normalize(text)];
		const result = new Set<string>();
		for (let i = 1; i < letters.length; i++) result.add(letters.slice(i - 1, i + 1).join(""));
		return result;
	};
	const allowed = pairs(quote),
		protectedPairs = pairs(secret);
	for (const pair of pairs(content)) if (protectedPairs.has(pair) && !allowed.has(pair)) return true;
	return false;
}

function safeUtterance(u: UtteranceRecord) {
	const q = u.question;
	const fields = q ? [q.header ?? "", q.text, ...q.options, ...q.selected, q.note ?? "", u.text] : [u.text];
	return (
		fields.reduce((size, s) => size + s.length, 0) <= 128000 &&
		!isUtteranceWithheldFromOutput(u) &&
		permitted(fields, safeMaterial)
	);
}

function maskedQuote(u: UtteranceRecord, text: string, hidden?: string[], content?: string) {
	const span = verifyQuoteAgainstUtterance(u, text);
	if (!span.verified) return;
	const continuous = u.text.slice(span.start, span.end) === text;
	if (
		hidden &&
		(!continuous ||
			hidden.some(
				(secret) => !disjoint(u.text, text, secret) || (content && privateSummary(u.text, content, text, secret)),
			))
	)
		return;
	const visible = continuous ? maskLocalPaths(u.text, span.start, span.end) : maskLocalPaths(text);
	// 去掉程序段后首尾拼出的整条也可能被账本核实，但没有连续原文，不能引用。
	const registeredPaste =
		span.grade === "pasted_or_composed" &&
		continuous &&
		visible === text &&
		!u.selection &&
		!u.supersededBy &&
		!u.spans.some((s) => s.kind === "program_delivered" && s.start < span.end && s.end > span.start);
	return {
		registeredPaste,
		excerpt: !!hidden,
		text: visible,
		bounds: continuous ? { start: span.start, end: span.end } : undefined,
	};
}

async function readMemory(storage: RecordsStorage, instance: string, input: LookupInput, records: LookupRecords) {
	const { index, ledger, sources, hidden, citedByDecision, incomplete } = await readSources(storage);
	if (incomplete) throw new Error("记录不完整");
	const own = `${sha256Hex(JSON.stringify([instance, input.inputId]))}/1`;
	const earlierQuestions = new Set(input.queryInputIds?.map((id) => `${sha256Hex(JSON.stringify([instance, id]))}/1`));
	const checks = new Map<string, boolean>();
	const origins = new Map<string, symbol>();
	function origin(u: UtteranceRecord) {
		const value = origins.get(u.utteranceId) ?? Symbol();
		origins.set(u.utteranceId, value);
		return value;
	}
	// 只保留本次内存快照上的核验能力。原始来源、会话标识与正文偏移均不交给模型。
	const resolveOriginal =
		(u: UtteranceRecord, bounds?: { start: number; end: number }, excerpt = false) =>
		(part: string) => {
			const checked = verifyQuoteAgainstUtterance(u, part);
			if (!checked.verified || checked.grade !== "typed" || u.text.slice(checked.start, checked.end) !== part)
				return;
			const range = uniqueSentence(u.text, part, bounds, excerpt || u.question?.selected.includes(part));
			if (!range) return;
			const full = verifyQuoteAgainstUtterance(u, range.text);
			// 全文核验可能返回更早的一次同文命中。补全位置本身也必须连续、纯键入。
			if (
				full.verified &&
				full.grade === "typed" &&
				!u.spans.some((s) => s.start < range.end && s.end > range.start) &&
				u.text.slice(range.start, range.end) === range.text
			)
				return range.text;
		};
	// 只在本轮只读回答中核对原始跨度。程序投递拼合、路径内的字、旧稿和计划按钮均不能引用。
	const readPaste = (u: UtteranceRecord, bounds?: { start: number; end: number }) => (part: string) => {
		if (!part.trim() || u.selection || u.supersededBy) return;
		const found = verifyQuoteAgainstUtterance(u, part);
		if (!found.verified || found.grade !== "pasted_or_composed" || u.text.slice(found.start, found.end) !== part)
			return;
		const exact = uniqueSentence(u.text, part, bounds, true);
		if (!exact || exact.text !== part) return;
		const spans = u.spans.filter((s) => s.start < exact.end && s.end > exact.start);
		if (!spans.length || spans.some((s) => s.kind === "program_delivered")) return;
		// 只在命中的粘贴和可见登记范围内补全条件，不能把相邻本人输入标成粘贴。
		const sentence = uniqueSentence(u.text, part, bounds);
		if (!sentence || sentence.start > exact.start || sentence.end < exact.end) return;
		const start = Math.max(sentence.start, bounds?.start ?? 0, Math.min(exact.start, ...spans.map((s) => s.start)));
		const end = Math.min(sentence.end, bounds?.end ?? u.text.length, Math.max(exact.end, ...spans.map((s) => s.end)));
		if (u.spans.some((s) => s.kind === "program_delivered" && s.start < end && s.end > start)) return part;
		const full = u.text.slice(start, end);
		if (full.length <= 300) return full;
		// 单句很长时保留匹配处所在的分句，尤其不能把紧靠在前面的否定词截掉。
		let left = exact.start,
			right = exact.end;
		while (left > start && !/[，,；;。！？!?\n]/u.test(u.text[left - 1] ?? "")) left--;
		while (right < end && !/[，,；;。！？!?\n]/u.test(u.text[right] ?? "")) right++;
		if (right - left <= 300) return u.text.slice(left, right);
		// 对超长分句也保留能容纳的前文，包括片段前的否定词。
		if (exact.end - left <= 300 && left < exact.start) return u.text.slice(left, exact.end);
		return part;
	};
	// 目录与查回原文共用这次快照。完整来源必须先过过滤，不能先节选再检查。
	function usable(u: UtteranceRecord) {
		const prior = checks.get(u.utteranceId);
		if (prior !== undefined) return prior;
		const ok = safeUtterance(u);
		checks.set(u.utteranceId, ok);
		return ok;
	}
	for (const u of index.utterances) {
		// 本轮输入不作为历史原话命中。已由决定账本逐字核验的引文仍能单独取证。
		if (
			u.agent === "browser" &&
			(u.messageId === own || (earlierQuestions.has(u.messageId) && !citedByDecision.has(u.utteranceId)))
		)
			continue;
		const whole = userWrittenWholeText(u);
		if (!whole) continue;
		const question = u.question;
		if (hidden.has(u.utteranceId) || !usable(u) || (whole !== u.text && !safeMaterial(whole))) {
			noteFiltered(records, "words");
			continue;
		}
		const source = u.kanbanTask;
		const task =
			source && permitted([instance, source.workspaceId, source.taskId])
				? {
						instanceId: instance,
						workspaceId: source.workspaceId,
						taskId: source.taskId,
						taskCreatedAt: source.taskCreatedAt,
					}
				: undefined;
		records.words.push({
			origin: origin(u),
			text: maskLocalPaths(whole),
			resolve: resolveOriginal(u),
			readPaste: readPaste(u),
			at: u.utteredAt,
			question: question
				? [question.header, question.text]
						.filter(Boolean)
						.map((t) => maskLocalPaths(t ?? ""))
						.join("\n")
				: undefined,
			selected: question?.selected.map((t) => maskLocalPaths(t)),
			options: question?.options.map((t) => maskLocalPaths(t)),
			task,
			composed: u.spans.some((s) => s.kind === "pasted_or_composed"),
		});
	}
	function verified(key: string, q: VerifiedQuoteView, i: number, content?: string) {
		const ref = sources.get(key)?.[i];
		if (!q.verified || q.hidden || ref?.source !== "utterance_index" || !q.quoteText) return null;
		const u = findUtteranceByReference(index.utterances, ref.utteranceId);
		if (!u || !usable(u)) return null;
		if (!safeMaterial(q.quoteText)) return null;
		const display = maskedQuote(u, q.quoteText, hidden.get(u.utteranceId), content);
		if (!display) return null;
		const typed = resolveOriginal(u, display.bounds, display.excerpt);
		return {
			origin: origin(u),
			text: display.text,
			excerpt: display.excerpt,
			registeredPaste: display.registeredPaste,
			readPaste: display.registeredPaste ? readPaste(u, display.bounds) : undefined,
			resolve(part: string) {
				if (q.grade !== "pasted_or_composed") return typed(part);
				if (!display.registeredPaste) return;
				if (part === q.quoteText) return part;
				// 登记范围内可能另有独立键入的一句。仍按纯键入核实，不把命中的粘贴半段放行。
				return typed(part) === part ? part : undefined;
			},
			composed: q.grade !== "typed",
			at: u.utteredAt,
			selected: display.excerpt ? undefined : q.selectedOptions?.map((t) => maskLocalPaths(t)),
		};
	}
	const changed = (d: (typeof ledger.decisions)[number]) =>
		d.withdrawal?.recordedAt ?? d.versions.at(-1)?.recordedAt ?? "";
	for (const d of ledger.decisions.sort((a, b) => (Date.parse(changed(b)) || 0) - (Date.parse(changed(a)) || 0))) {
		let withdrawal = d.withdrawal ? verified(d.decisionId, d.withdrawal.quote, 0) : undefined;
		const versions = d.versions.map((v) => {
			const quotes = v.quotes.map((q, i) => verified(v.reference, q, i, v.content)).filter((q) => q !== null);
			if (
				quotes.length !== v.quotes.length ||
				v.content.length > 128000 ||
				!permitted([v.content, ...v.quotes.map((q) => q.quoteText)], safeMaterial)
			) {
				noteFiltered(records, "decisions");
				if (v === d.versions.at(-1) && withdrawal) withdrawal = null;
				return { reference: v.reference, status: v.status, quotes: [] };
			}
			if (
				withdrawal &&
				v === d.versions.at(-1) &&
				!permitted(
					[v.content, ...v.quotes.map((q) => q.quoteText), d.withdrawal?.quote.quoteText ?? ""],
					safeMaterial,
				)
			) {
				noteFiltered(records, "decisions");
				withdrawal = null;
				return { reference: v.reference, status: v.status, quotes: [] };
			}
			return {
				reference: v.reference,
				at: Number.isFinite(Date.parse(v.recordedAt)) ? new Date(v.recordedAt).toISOString() : undefined,
				status: v.status,
				strength: v.strength,
				content: maskLocalPaths(v.content),
				quotes,
			};
		});
		records.decisions.push({
			id: d.decisionId,
			versions,
			withdrawal,
		});
	}
}

const stages = { backlog: "待办", in_progress: "进行中", review: "待审核", validation: "待验证", trash: "已结案" };
async function readCards(input: LookupInput, records: LookupRecords, facts?: CardFacts) {
	const { task } = input;
	if (!task || !/^[a-z0-9-]{1,128}$/u.test(task.workspaceId)) throw new Error("无法确认本机项目");
	const { board, sessions } = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
		getRuntimeHomePath(),
		task.workspaceId,
	);
	if (!board) throw new Error("缺少快照");
	let transferred = 0;
	const cardFields = new Map<string, string[]>();
	const releaseTargets: Parameters<CardFacts["releases"]>[1][number][] = [];
	const waitingTargets: Parameters<CardFacts["waiting"]>[1][number][] = [];
	const project = { instanceId: records.instanceId, workspaceId: task.workspaceId };
	const visible = (text?: string) => {
		if (!text?.trim()) return;
		if (safeLookupReply(text)) return text;
		records.gaps.add("部分卡片的简介、进展、待答问题或结案信息不能展示。");
		return;
	};
	for (const column of board.columns)
		for (const card of column.cards) {
			const selected = task.taskId === card.id;
			if (card.taskPeerInstanceOwnershipTransfer || (selected && card.createdAt !== task.taskCreatedAt)) {
				if (card.taskPeerInstanceOwnershipTransfer) transferred++;
				noteFiltered(records, "cards");
				continue;
			}
			const id = resolveMainTaskConversationSessionId(card);
			const summary = sessions[id];
			const latest = summary?.agentWorkProgressEntries?.at(-1);
			const closed = card.taskClosureSummary;
			const details =
				column.id === "trash" &&
				closed?.isCurrentlyClosed &&
				closed.eventKind !== "reopened" &&
				closed.taskIdentity.workspaceId === task.workspaceId &&
				closed.taskIdentity.taskId === card.id &&
				closed.taskIdentity.taskIncarnationCreatedAtEpochMs === card.createdAt &&
				closed.recordedAtEpochMs >= card.createdAt &&
				closed.recordedAtEpochMs <= Date.now()
					? closed.details
					: undefined;
			const next = details?.successorTask;
			const notAdopted = details?.outcome === "plan_retired" || details?.outcome === "implementation_unnecessary";
			// 同一张卡的待答题面稍后才读到，复核时仍须包含原始字段，不能只看展示用的节选。
			const fields = [
				card.title,
				latest?.progressText ?? "",
				latest?.outcomeExplanation ?? "",
				card.prompt,
				card.taskSubtitle ?? "",
				card.taskDescription ?? "",
				details?.reason ?? "",
				next?.workspaceId ?? "",
				next?.taskId ?? "",
				task.workspaceId,
				card.id,
			];
			if (
				card.title.length > 150 ||
				!safeLookupReply(card.title) ||
				!safeLookupReply(card.id) ||
				!permitted(fields, safeMaterial)
			) {
				noteFiltered(records, "cards");
				continue;
			}
			let session: string | undefined;
			let bound: RuntimeTaskSessionSummary | undefined;
			if (
				summary &&
				summary.taskId === id &&
				(summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId) === card.id &&
				summary.startedAt != null &&
				summary.startedAt >= card.createdAt &&
				summary.updatedAt >= summary.startedAt &&
				summary.updatedAt <= Date.now()
			) {
				bound = summary;
				const facets = resolveSessionFacets(summary);
				const { turnOwner, liveness } = facets;
				// 结构化问题与持久化原生问题可能早于用户回合落盘。等待读取器再核题面所属和处理记录。
				if (
					!card.taskShelvingState?.isShelved &&
					column.id !== "trash" &&
					column.id !== "backlog" &&
					(liveness === "live" || liveness === "exited")
				) {
					cardFields.set(card.id, fields);
					waitingTargets.push({ taskId: card.id, taskCreatedAt: card.createdAt, session: summary });
				}
				session =
					liveness === "failed"
						? "主会话失败"
						: liveness === "interrupted"
							? "主会话中断"
							: turnOwner === "agent"
								? "主会话由执行方处理"
								: turnOwner === "user"
									? "主会话已交给用户"
									: "主会话空闲";
			}
			if (!notAdopted)
				releaseTargets.push({
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					workspacePath: bound?.workspacePath ?? undefined,
				});
			const progress =
				bound &&
				latest &&
				latest.owningKanbanTaskConversationSessionId === id &&
				latest.recordedAt >= card.createdAt &&
				latest.recordedAt <= Date.now()
					? visible(latest.progressText)
					: undefined;
			records.cards.push({
				instanceId: records.instanceId,
				workspaceId: task.workspaceId,
				taskId: card.id,
				title: card.title,
				description: visible(card.taskDescription),
				progress,
				selected,
				column: stages[column.id] + (card.taskShelvingState?.isShelved ? "（已搁置）" : ""),
				taskCreatedAt: card.createdAt,
				updated: card.updatedAt,
				session,
				closure: details ? TASK_CLOSURE_OUTCOME_LABELS[details.outcome] : undefined,
				closureReason: visible(details?.reason),
				successor:
					next &&
					visible(next.workspaceId) &&
					visible(next.taskId) &&
					next.taskIncarnationCreatedAtEpochMs > 0 &&
					next.taskIncarnationCreatedAtEpochMs <= Date.now()
						? {
								instanceId: records.instanceId,
								workspaceId: next.workspaceId,
								taskId: next.taskId,
								taskCreatedAt: next.taskIncarnationCreatedAtEpochMs,
							}
						: undefined,
				release: notAdopted ? "这张卡的改动没采用" : undefined,
			});
		}
	const [releases, waiting] = await Promise.all([
		facts?.releases(project, releaseTargets).catch(() => {
			records.gaps.add("交回或部署记录不可读，无法核实上线状态。");
			return null;
		}),
		facts?.waiting(project, waitingTargets).catch(() => {
			records.gaps.add("待答问题或所属会话无法核实。");
			return null;
		}),
	]);
	records.cards = records.cards.filter((c) => {
		c.release ??= releases?.get(c.taskId) ?? "看不出";
		const question = waiting?.get(c.taskId);
		if (!question) return true;
		const fields = cardFields.get(c.taskId);
		if (
			!fields ||
			!permitted([...fields, ...question.fields, question.text], safeMaterial) ||
			!safeLookupReply(question.text)
		) {
			noteFiltered(records, "cards");
			return false;
		}
		c.waiting = question.text;
		return true;
	});
	if (transferred) records.gaps.add(`未展示的卡片中有 ${transferred} 张涉及跨实例移交，未查询其他实例上的执行情况。`);
	records.cardsRead = true;
	if (!records.cards.some((c) => c.selected)) records.gaps.add("未能核实原试用卡，进展和交付结果未知。");
}
