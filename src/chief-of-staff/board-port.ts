import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecrets } from "deterministic-session-context-core/core";
import { openDatabase } from "../chair/grant";
import { type RuntimeBoardData, runtimeBoardDataSchema, taskMessageDraftSaveRequestSchema } from "../core/api-contract";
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
} from "../user-intent-records/utterance-index";
import type { CardPort, Exchange, Opening } from "./conversation";
import { CHIEF_CONVERSATION_SCHEMA_VERSION, type Conversation, conversationSchema } from "./conversation";
import type { Hosting } from "./hosting";
import { excerpt, type LookupInput, type LookupRecords, type LookupSource, lookupQuery, querySource } from "./lookup";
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
export async function trialStorage(
	root: string,
	instanceId: string,
	intentRoot: string,
	readOnly: boolean,
	additionalSources?: ReadonlyMap<string, LookupSource>,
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
	sources.set(instanceId, (input) => readLookup(storage, instanceId, input));
	return {
		...records,
		async lookup(input: LookupInput) {
			if (!permitted([input.text, ...input.terms])) return "查询内容无法安全展示，请换用简短的业务关键词。";
			const reply = await querySource(sources, input);
			return safeLookupReply(reply)
				? reply
				: "已查所选记录，结果无法完整安全展示。请缩小关键词范围或按决定编号查询。";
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
	for (const message of state.messages) {
		if (message.lookup && message.reply && !safeLookupReply(message.reply))
			message.reply = "这条查证结果暂不可展示，请重新查询";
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
	onRoute?: (
		message: Exchange,
		discussion: string,
		signal: AbortSignal,
	) => Promise<string | { outsideTrial?: { revision: string }; answer?: string; lookup?: boolean } | undefined>;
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
/** 只略过网址主体，不吞掉查询参数、相邻的标点和本地路径。 */
function hasLocalPath(text: string) {
	const plain = text
		.replace(/https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\p{L}\p{N}._~+%/-]*)?[\p{Pe}\p{Pf}"']*/giu, " ")
		.replace(/%2f/giu, "/")
		.replace(/%5c/giu, "\\");
	return (
		/file:\/|[a-z]:[\\/]|\\\\|~\/|\/(?:Users|private|Volumes|Library|home|tmp|etc|var|opt|usr|Applications)(?:\/|$)/iu.test(
			plain,
		) ||
		/[\p{Pe}\p{Pf}]\/[\p{L}\p{N}._-]+\//u.test(plain) ||
		/(?:^|[^\p{L}\p{N}\p{Pe}\p{Pf}._-])\/(?!plan(?:$|[^\w./-])|review(?:$|[^\w./-]))[^\s/]/iu.test(plain)
	);
}
export function safeLookupReply(text: string): boolean {
	return text.length <= 24000 && !hasLocalPath(text) && safeMaterial(text);
}

function permitted(fields: string[], check = safeLookupReply) {
	return fields.every(check) && (fields.length < 2 || (check(fields.join("\n")) && check(fields.join(""))));
}

async function readLookup(storage: RecordsStorage, instance: string, input: LookupInput) {
	const checked = input.task
		? `所选项目的本机看板快照${input.progress ? "和最近试用回报" : "，无可用的试用回报"}`
		: "未指定项目，未查卡片";
	const scope = `本机原话索引、决定全部版本与撤回记录。${checked}。未查其他项目的卡、其他机器、未收录会话和实际部署。按编号和关键词查找，记录可能尚未更新。`;
	const records: LookupRecords = { instanceId: instance, scope, words: [], decisions: [], cards: [], gaps: new Set() };
	const gaps = records.gaps;
	const coverage = await readUtteranceCoverage(storage).catch(() => null);
	const cockpit = input.cockpit;
	if (
		!coverage?.lastRun?.caughtUp ||
		Object.values(coverage.sessions).some((s) => s?.status !== "collected" || s.needsRecheck)
	)
		gaps.add("部分会话尚未收录、需要复核或缺少收录进度。");
	if (cockpit?.status !== "caught_up") gaps.add("驾驶舱记录尚未补齐或缺少补读进度。");
	if (coverage?.lastRun?.finishedAt) records.coverage = coverage.lastRun.finishedAt;
	if (cockpit && "checkedAt" in cockpit) records.cockpit = cockpit.checkedAt;
	await readMemory(storage, instance, input, records).catch(() => {
		records.words = [];
		records.decisions = [];
		gaps.add("本机原话或决定记录未读全，暂不引用。");
	});
	if (input.task)
		await readCards(input, records).catch(() => {
			records.cards = [];
			gaps.add("所选项目的本机看板快照不可读，进展和交付结果未知。");
		});
	return records;
}

async function readMemory(storage: RecordsStorage, instance: string, input: LookupInput, records: LookupRecords) {
	const index = await loadUtteranceIndex(storage);
	const changes = await readRecordLines(recordsPaths.decisionChanges(storage.rootDirectory));
	const ledger = projectDecisionLedger(changes.records, index.utterances);
	if (index.unreadableLineCount || changes.unreadableLineCount || ledger.skippedChangeRecordCount)
		throw new Error("记录不完整");
	const sources = new Map<string, DecisionQuote[]>();
	const hidden = new Set<string>();
	for (const raw of changes.records) {
		const r = decisionChangeRecordSchema.parse(raw);
		const quotes = r.recordType === "decision_version" ? r.quotes : [r.quote];
		for (const q of quotes) {
			if (q.source === "utterance_index" && q.hidden) {
				const u = findUtteranceByReference(index.utterances, q.utteranceId);
				if (u) hidden.add(u.utteranceId);
			}
		}
		if (r.recordType === "decision_withdrawal") sources.set(r.decisionId, quotes);
		if (r.recordType === "decision_version") sources.set(formatDecisionReference(r), quotes);
	}
	const query = lookupQuery(input);
	const own = `${sha256Hex(JSON.stringify([instance, input.inputId]))}/1`;
	const filtered = "有些来源不可核实、内容受限或过长，未展示。";
	const checks = new Map<string, boolean>();
	// 先对正文、题面和引用作无副作用的粗筛。只有实际要用的来源才逐项检查全文，全文不通过就不能摘录。
	function usable(u: UtteranceRecord) {
		const prior = checks.get(u.utteranceId);
		if (prior !== undefined) return prior;
		const q = u.question;
		const fields = q ? [q.header ?? "", q.text, ...q.options, ...q.selected, q.note ?? "", u.text] : [u.text];
		const ok =
			!(u.agent === "browser" && u.messageId === own) &&
			!hidden.has(u.utteranceId) &&
			fields.reduce((size, s) => size + s.length, 0) <= 128000 &&
			!isUtteranceWithheldFromOutput(u) &&
			permitted(fields, safeMaterial);
		checks.set(u.utteranceId, ok);
		return ok;
	}
	function piece(text: string, limit = 640) {
		const part = excerpt(text, query.terms, limit);
		return safeLookupReply(part.text) ? part : null;
	}
	const candidates =
		!query.terms.length && !query.recentWords
			? []
			: index.utterances
					.flatMap((u) => {
						if (u.agent === "browser" && u.messageId === own) return [];
						const weight = query.recentWords
							? 1
							: query.score(`${userWrittenWholeText(u)}\n${u.question?.text ?? ""}`);
						return weight ? [{ u, weight }] : [];
					})
					.sort((a, b) => b.weight - a.weight || (b.u.utteredAt ?? "").localeCompare(a.u.utteredAt ?? ""));
	for (const { u } of candidates) {
		// 第五条可展示的材料只用于告知还有未展开原话。
		if (records.words.length >= 5) break;
		if (!usable(u)) {
			records.gaps.add(filtered);
			continue;
		}
		const whole = userWrittenWholeText(u);
		const body = piece(whole);
		const question = u.question && piece(u.question.text, 240);
		if (!whole || !body || (u.question && !question) || (whole !== u.text && !safeMaterial(whole))) {
			records.gaps.add(filtered);
			continue;
		}
		records.words.push({
			...body,
			at: u.utteredAt,
			question: question ? (question.excerpt ? "（节选）" : "") + question.text : undefined,
			composed: u.spans.some((s) => s.kind === "pasted_or_composed"),
		});
	}
	function verified(key: string, q: VerifiedQuoteView, i: number) {
		const ref = sources.get(key)?.[i];
		if (!q.verified || q.hidden || ref?.source !== "utterance_index" || !q.quoteText) return null;
		const u = findUtteranceByReference(index.utterances, ref.utteranceId);
		if (!u || !usable(u)) return null;
		const body = piece(q.quoteText);
		return body ? { ...body, at: u.utteredAt } : null;
	}
	const changed = (d: (typeof ledger.decisions)[number]) =>
		d.withdrawal?.recordedAt ?? d.versions.at(-1)?.recordedAt ?? "";
	const implicit = query.wantsSelected && input.reference?.split("@")[0];
	for (const d of ledger.decisions.sort((a, b) => changed(b).localeCompare(changed(a)))) {
		const id = d.decisionId.toLowerCase();
		const direct = implicit === d.decisionId || query.refs.some((ref) => ref.split("@")[0] === id);
		if (query.listByStatus && !query.matchesStatus(!!d.withdrawal, d.versions.length)) continue;
		if (
			!direct &&
			!query.recentDecisions &&
			!query.listByStatus &&
			!query.score(d.withdrawal?.quote.quoteText ?? "") &&
			!d.versions.some((v) => query.score(v.content) || v.quotes.some((q) => query.score(q.quoteText)))
		)
			continue;
		if ((query.recentDecisions || query.listByStatus) && records.decisions.length >= 4) break;
		const versions = d.versions.map((v) => {
			const quotes = v.quotes.map((q, i) => verified(v.reference, q, i)).filter((q) => q !== null);
			if (
				quotes.length !== v.quotes.length ||
				v.content.length > 128000 ||
				!permitted([v.content, ...quotes.map((q) => q.text)], safeMaterial)
			) {
				records.gaps.add(filtered);
				return { reference: v.reference, status: v.status, quotes: [] };
			}
			const content = piece(v.content);
			if (!content) records.gaps.add(filtered);
			return {
				reference: v.reference,
				status: v.status,
				content: content?.text,
				shortened: content?.excerpt,
				quotes,
			};
		});
		if (query.recentDecisions && !versions.at(-1)?.quotes.length) continue;
		records.decisions.push({
			id: d.decisionId,
			versions,
			withdrawal: d.withdrawal ? verified(d.decisionId, d.withdrawal.quote, 0) : undefined,
		});
	}
}

const stages = { backlog: "待办", in_progress: "进行中", review: "待审核", validation: "待验证", trash: "已结案" };
async function readCards(input: LookupInput, records: LookupRecords) {
	const { task, text } = input;
	if (!task || !/^[a-z0-9-]{1,128}$/u.test(task.workspaceId)) throw new Error("无法确认本机项目");
	const { terms } = lookupQuery(input);
	const { board, sessions } = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
		getRuntimeHomePath(),
		task.workspaceId,
	);
	if (!board) throw new Error("缺少快照");
	for (const column of board.columns)
		for (const card of column.cards) {
			const selected = task.taskId === card.id;
			if (card.taskPeerInstanceOwnershipTransfer || (selected && card.createdAt !== task.taskCreatedAt)) continue;
			if (
				!selected &&
				!text.includes(card.id) &&
				!text.includes(card.title) &&
				!terms.some((t) => card.title.toLowerCase().includes(t))
			)
				continue;
			const id = resolveMainTaskConversationSessionId(card);
			const summary = sessions[id];
			const latest = summary?.agentWorkProgressEntries?.at(-1);
			// 题面和进展只用于拦截受限信息，不输出正文，也不解析其中的路径。
			if (
				card.title.length > 150 ||
				!safeLookupReply(card.title) ||
				!permitted(
					[
						card.title,
						latest?.progressText ?? "",
						card.prompt,
						card.taskDescription ?? "",
						task.workspaceId,
						card.id,
					],
					safeMaterial,
				)
			) {
				records.gaps.add("有些卡片内容受限或过长，未展示。");
				continue;
			}
			let session: string | undefined;
			if (
				summary &&
				summary.taskId === id &&
				summary.startedAt != null &&
				summary.startedAt >= card.createdAt &&
				summary.updatedAt >= summary.startedAt &&
				summary.updatedAt <= Date.now()
			) {
				const { turnOwner, liveness } = resolveSessionFacets(summary);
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
			const closed = card.taskClosureSummary;
			const closure =
				column.id === "trash" &&
				closed?.isCurrentlyClosed &&
				closed.eventKind !== "reopened" &&
				closed.taskIdentity.workspaceId === task.workspaceId &&
				closed.taskIdentity.taskId === card.id &&
				closed.taskIdentity.taskIncarnationCreatedAtEpochMs === card.createdAt &&
				closed.recordedAtEpochMs >= card.createdAt &&
				closed.recordedAtEpochMs <= Date.now()
					? TASK_CLOSURE_OUTCOME_LABELS[closed.details.outcome]
					: undefined;
			records.cards.push({
				instanceId: records.instanceId,
				workspaceId: task.workspaceId,
				taskId: card.id,
				title: card.title,
				selected,
				column: stages[column.id] + (card.taskShelvingState?.isShelved ? "（已搁置）" : ""),
				taskCreatedAt: card.createdAt,
				updated: card.updatedAt,
				session,
				closure,
			});
		}
	if (!records.cards.some((c) => c.selected)) records.gaps.add("未能核实原试用卡，进展和交付结果未知。");
}
