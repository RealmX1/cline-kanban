// 接口 host-access.ts 的真实实现。这个模块里只有本文件直接读看板的状态和复用看板的转录读取；
// 发消息与查建卡人由命令层传入。驾驶舱确认索引的首次升级由运行时补读时在处理锁内完成。
import { readFile, realpath, stat } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { DSCC_PARSER_VERSION, REDACTION_POLICY_VERSION, redactSecrets } from "deterministic-session-context-core/core";
import { resolveVerifiedAntigravityNativeTranscriptPath } from "../agent-session-history/antigravity-native-transcript";
import { parseTranscriptJsonRecord } from "../agent-session-history/bounded-agent-transcript-reader";
import { followClaudeCodeConversationContinuedInChainFromTranscript } from "../agent-session-history/claude-code-transcript-continued-in-chain";
import { listCodexTranscriptFiles } from "../agent-session-history/codex-native-conversation-transcript-location-for-resume";
import {
	codexTranscriptJsonlPath,
	codexTranscriptMetadataMatchesPersistentMainConversation,
	codexTranscriptNativeStorageRoot,
	openCodexTranscriptReadSource,
	statCodexTranscriptReadSource,
} from "../agent-session-history/codex-transcript-read-source";
import { isClaudeCodeUserInterruptionMarkerRecord } from "../agent-session-history/native-agent-conversation-transcript-activity";
import {
	parseTranscriptToSessionExtractionTrace,
	verifiedHumanSpans,
} from "../agent-session-history/session-context-core-transcript-bridge";
import { indexSessionProvenance, type SessionProvenance } from "../agent-session-history/session-provenance";
import {
	handlingDirectory,
	listConfirmedCockpitRecords,
	readCockpitEvidenceByRecordId,
	withRecordLock,
} from "../cockpit/records";
import type { MessageProvenance, QueuedTaskPromptDeliveryEntry } from "../core/api-contract";
import { deliveredMessageText, resolveManagedTaskPromptDeliveryMetadata } from "../core/managed-task-prompt-delivery";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { resolveSessionFacets } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordGatedUntilAgentIdle,
	isTaskMessageInjectionRecordPossiblyDelivered,
	readTaskMessageInjectionLedger,
	type TaskMessageInjectionRecord,
} from "../core/task-message-injection-ledger";
import { readDailyWorkProgressStatisticsStore } from "../daily-work-progress-statistics/daily-work-progress-statistics-store";
import { readKanbanInstanceIdentitiesForRelationPresentation } from "../peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readSessionDeliveryRecords, sessionDeliveryRevision } from "../state/session-delivery-records";
import {
	getWorkspaceDirectoryPath,
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceSessionsById,
	loadWorkspaceBoardById,
} from "../state/workspace-state";
import {
	BROWSER_UTTERANCE_SCHEMA_VERSION,
	type BrowserRecord,
	BrowserRecordError,
	browserRecordSchema,
	collectBrowserRecord,
} from "./browser-records";
import type {
	HostDeliveryRecord,
	HostMessageDeliveryReport,
	HostParsedTranscript,
	HostSession,
	HostTaskCard,
	HostTranscriptRead,
	ReadCockpitEvidence,
	UserIntentHostAccess,
} from "./host-access";
import { containsQuotaPercentage } from "./quota-status-talk";
import {
	ensureRecordsRoot,
	fileExists,
	isMissingFileError,
	RecordsLockTimeout,
	type RecordsStorage,
	recordsPaths,
	writeJsonFileAtomic,
} from "./records-storage";
import {
	KANBAN_DELIVERY_MESSAGE_TYPES,
	type KanbanDeliveryMessageType,
	type ParsedUserInput,
} from "./utterance-collection";
import { sha256Hex } from "./utterance-index";
import { AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES, deviceScopeForUtterances } from "./utterance-scope";
import {
	hasCodexPlanApprovalEvidence,
	markClaudeDraftReplacements,
	verifiedAntigravityInput,
} from "./utterance-source-evidence";

export { AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES };
export async function utteranceDeviceScope() {
	return deviceScopeForUtterances(await readKanbanInstanceIdentitiesForRelationPresentation());
}

async function verifiedAntigravityPath(session: HostSession) {
	const path = session.transcriptPath;
	const resolved = path ? await realpath(path).catch(() => null) : null;
	const conversationId = session.nativeSessionId || (resolved ? basename(dirname(dirname(dirname(resolved)))) : "");
	return resolveVerifiedAntigravityNativeTranscriptPath({ conversationId, recordedTranscriptPath: resolved ?? path });
}

// 保持原始换行与空行。父段边界按原生字节计，写入中的末行留待下一次，不影响已完成行。
async function readCodexFile(path: string, nativeSessionId?: string): Promise<HostTranscriptRead> {
	const source = await openCodexTranscriptReadSource(path, nativeSessionId);
	try {
		const stats = await source.stat();
		if (stats.size > MAXIMUM_TRANSCRIPT_BYTES) return { status: "unreadable", reason: "转录超过一次能读的大小上限" };
		const buffer = Buffer.allocUnsafe(stats.size);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await source.read(buffer, offset, buffer.length - offset, offset);
			if (!bytesRead) return { status: "unreadable", reason: "Codex 分片在读取时被截断" };
			offset += bytesRead;
		}
		const end = buffer.lastIndexOf(10) + 1;
		const jsonlText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, end));
		return {
			status: "read",
			jsonlText,
			sizeBytes: stats.size,
			modifiedAtMs: stats.mtimeMs,
			...(end !== stats.size ? { incompleteReason: "Codex 转录末行不完整" } : {}),
		};
	} finally {
		await source.close();
	}
}

/** 归档可能搬走旧分片。只认同一存储内唯一的同名文件，不用最新文件的同行号替代。 */
async function readExactCodexFile(path: string, sessionId: string): Promise<HostTranscriptRead> {
	try {
		return await readCodexFile(path);
	} catch (error) {
		const root = codexTranscriptNativeStorageRoot(path);
		if (!root || !sessionId || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const sibling = join(dirname(root), basename(root) === "sessions" ? "archived_sessions" : "sessions");
		const name = basename(codexTranscriptJsonlPath(path));
		const matches = (await listCodexTranscriptFiles(sibling)).filter(
			(candidate) => basename(codexTranscriptJsonlPath(candidate)) === name,
		);
		if (matches.length !== 1 || !matches[0]) throw error;
		const read = await readCodexFile(matches[0]);
		if (read.status !== "read") return read;
		const header = parseTranscriptJsonRecord(read.jsonlText.split("\n", 1)[0] ?? "");
		if (!header || !codexTranscriptMetadataMatchesPersistentMainConversation(sessionId, header))
			return { status: "unreadable", reason: "归档分片的会话身份不匹配" };
		return { ...read, sourcePath: matches[0] };
	}
}

function promptLocator(agent: string, locator: string, line: number) {
	return agent === "antigravity" ? `${locator}@line-${line}` : locator;
}

const MAXIMUM_TRANSCRIPT_BYTES = 256 * 1024 * 1024;

function describeError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function toIso(epochMs: number | null | undefined): string | null {
	return typeof epochMs === "number" && Number.isFinite(epochMs) ? new Date(epochMs).toISOString() : null;
}

function toMessageType(value: string): KanbanDeliveryMessageType {
	return (KANBAN_DELIVERY_MESSAGE_TYPES as readonly string[]).includes(value)
		? (value as KanbanDeliveryMessageType)
		: "unknown";
}

function toHostDeliveryRecord(entry: QueuedTaskPromptDeliveryEntry): HostDeliveryRecord {
	const metadata = resolveManagedTaskPromptDeliveryMetadata(entry);
	return {
		kanbanSessionId: entry.taskId,
		messageType: toMessageType(metadata.messageType),
		sourceLabel: metadata.sourceLabel,
		text: deliveredMessageText(entry),
		contextOnly:
			entry.provenance !== undefined &&
			metadata.messageType !== "session_startup" &&
			(entry.provenance.author === "programmatic" ||
				entry.provenance.author === "agent" ||
				(entry.provenance.purpose === "user_decision_answer" && entry.provenance.evidence === "runtime") ||
				entry.provenance.evidence === "forwarded" ||
				entry.provenance.evidence === "missing" ||
				(metadata.messageType === "human_message" &&
					entry.provenance.author !== "human" &&
					entry.provenance.initiator !== "human")),
		...(entry.voiceInput ? { voice: true, voiceComposed: entry.voiceInput.composed } : {}),
		registeredAt: toIso(entry.enqueuedAt),
	};
}

/**
 * 把核心包解析出的条目变成这个模块认的用户输入。只取三种：用户消息、选项作答、驳回计划时附的话。
 * 工具调用被拒时的附言第一版不收。
 */
export function parseUserInputsWithSessionContextCore(
	agent: string,
	jsonlText: string,
	transcriptPath: string,
	provenance?: SessionProvenance,
): HostParsedTranscript | null {
	if (!AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES.includes(agent)) return null;
	const origins = new Map<number, { origin: MessageProvenance; text: string }>();
	const trace = parseTranscriptToSessionExtractionTrace({
		jsonlText,
		agentId: agent,
		provenance,
		observeProvenanceOnly: true,
		onPromptProvenance: (line, origin, prompt) => origins.set(line, { origin, text: prompt.text }),
		sourceFile: transcriptPath,
		// 回合中途的排队消息只有这里要：下面每一条都会对着投递登记比对。
		sanitizationOptions: { keepClaudeMidTurnQueuedCommands: true },
	});
	if (!trace) return null;
	const inputs: ParsedUserInput[] = [];
	const lines = jsonlText.split("\n");
	const recordAt = (n: number) => parseTranscriptJsonRecord(lines[n - 1] ?? "");
	if (agent === "antigravity" && trace.rawLines.some((line) => line.parseError))
		throw new Error("Antigravity 转录含无法解析的记录");
	for (const item of trace.canonicalItems) {
		if (item.kind === "user_prompt") {
			const { startLine, endLine } = item.sourceSpan;
			const bound = origins.get(startLine);
			const origin = bound?.origin;
			const systemInput = agent === "antigravity" && recordAt(startLine)?.source === "SYSTEM_SDK";
			const sourceUnknown =
				origin?.evidence === "ambiguous" ||
				(origin?.evidence === "delivery_history" &&
					origin.author === "unknown" &&
					origin.purpose === "human_message") ||
				(agent === "antigravity" &&
					!systemInput &&
					!verifiedAntigravityInput(recordAt, startLine, endLine, "prompt"));
			const managedContext =
				origin?.author === "agent" ||
				origin?.author === "programmatic" ||
				origin?.evidence === "forwarded" ||
				(origin?.purpose === "user_decision_answer" && origin.evidence === "runtime");
			// Codex 的异步提问：作答是一条用户消息，正文是程序包的；拆成逐题的回答，与同步提问一个样子。
			if (item.asyncQuestionReplies) {
				item.asyncQuestionReplies.forEach((reply, index) => {
					if (!reply.answerText.trim()) return;
					const offered = reply.offeredOptionLabels ?? [];
					const pickedOffered = offered.includes(reply.answerText);
					inputs.push({
						kind: "option_answer",
						...(sourceUnknown || managedContext || origin?.author === "mixed" ? { sourceUnknown: true } : {}),
						messageId:
							reply.toolCallId !== null && reply.questionIndex !== null
								? `${reply.toolCallId}/q${reply.questionIndex + 1}`
								: `${item.nativeMessageId ?? item.sourceSpan.sourceLocator}/q${index + 1}`,
						utteredAt: item.timestampIso,
						question: {
							text: reply.questionText,
							header: null,
							options: offered,
							selected: pickedOffered ? [reply.answerText] : [],
							note: pickedOffered ? null : reply.answerText,
						},
						// 这层包装是一条普通的用户消息，谁都能发出同形的文字：带上原文去对投递登记，
						// 并标明同一份转录里有没有它回答的那次提问。
						wrapperText: item.text,
						// 自由输入题没有选项，是否对上原提问由解析包单独核对。
						questionCallFound: reply.askedQuestionFound === true,
						startLine: item.sourceSpan.startLine,
					});
				});
				continue;
			}
			const spans =
				bound && origin?.author === "mixed" && !systemInput
					? verifiedHumanSpans(origin, bound.text, item.text)
					: [];
			const humanParts = spans ?? [];
			const onlyDeliveryId = origin?.deliveryIds?.length === 1 ? origin.deliveryIds[0] : undefined;
			const voice =
				humanParts.length > 0 &&
				humanParts.every((part) => {
					const deliveryId = part.deliveryId ?? onlyDeliveryId;
					return deliveryId && provenance?.isVoiceDelivery?.(deliveryId);
				});
			inputs.push({
				kind: "prompt",
				variant: "typed",
				...(origin?.author === "mixed"
					? {
							verifiedDelivery: {
								startup: origin.purpose === "session_startup",
								humanRanges: humanParts.map(({ start, end }) => ({ start, end })),
								...(voice ? { voice: true } : {}),
							},
						}
					: {}),
				messageId: promptLocator(agent, item.nativeMessageId ?? item.sourceSpan.sourceLocator, startLine),
				...(sourceUnknown || !spans ? { sourceUnknown: true } : {}),
				...(agent === "codex" && item.text === "Implement the plan."
					? { planApproval: hasCodexPlanApprovalEvidence(recordAt, startLine, inputs.at(-1)?.startLine ?? 0) }
					: {}),
				utteredAt: item.timestampIso,
				text: item.text,
				segments: item.inputSegments ?? null,
				midTurn: item.promptSource === "mid_turn_queued_command",
				declaredProgrammatic:
					systemInput ||
					managedContext ||
					item.authorship !== "human_typed" ||
					item.programmaticDeclarationSource !== null,
				harnessExpanded: item.promptSource === "codex_skill_expansion",
				startLine: item.sourceSpan.startLine,
			});
			continue;
		}
		if (item.kind === "structured_user_decision") {
			if (item.resolutionState !== "answered") continue;
			item.questions.forEach((question, index) => {
				if (question.selectedOptionLabels.length === 0 && !question.freeTextNote?.trim()) return;
				inputs.push({
					kind: "option_answer",
					messageId: `${promptLocator(agent, item.toolCallId ?? item.sourceSpan.sourceLocator, item.sourceSpan.endLine)}/q${index + 1}`,
					...(agent === "antigravity" &&
					!verifiedAntigravityInput(recordAt, item.sourceSpan.startLine, item.sourceSpan.endLine, "answer")
						? { sourceUnknown: true }
						: {}),
					utteredAt: item.timestampIso,
					question: {
						text: question.questionText,
						header: question.header,
						options: question.options.map((option) => option.label),
						selected: question.selectedOptionLabels,
						note: question.freeTextNote,
					},
					startLine: item.sourceSpan.startLine,
				});
			});
			continue;
		}
		if (item.kind === "plan_lifecycle_event" && item.stage === "rejected_followup" && item.followupInstructionText) {
			inputs.push({
				kind: "prompt",
				variant: "plan_rejection_followup",
				messageId: `${item.sourceSpan.sourceLocator}/plan-rejection-followup`,
				utteredAt: item.timestampIso,
				text: item.followupInstructionText,
				segments: item.followupInstructionSegments ?? null,
				midTurn: false,
				declaredProgrammatic: false,
				harnessExpanded: false,
				startLine: item.sourceSpan.startLine,
			});
		}
	}
	if (agent === "claude" && trace.metadata.sessionId)
		markClaudeDraftReplacements(inputs, trace.metadata.sessionId, recordAt, isClaudeCodeUserInterruptionMarkerRecord);
	return { inputs, nativeSessionId: trace.metadata.sessionId || null };
}

export function findAssistantTextBeforeUserMessageWithSessionContextCore(
	agent: string,
	jsonlText: string,
	transcriptPath: string,
	messageId: string,
): { messageId: string; text: string } | null {
	const trace = parseTranscriptToSessionExtractionTrace({
		jsonlText,
		agentId: agent,
		sourceFile: transcriptPath,
		sanitizationOptions: { keepClaudeMidTurnQueuedCommands: true },
	});
	if (!trace) return null;
	// 只认紧挨在用户这句话之前的那一条 agent 文字。更早的 agent 文字不算：
	// 前一条提到某条决定、最后一条问的是别的事，用户回「可」回答的是最后那条。
	// 中间隔着别的用户输入（另一条消息、选项作答、计划的批准或驳回）时也不算。
	let lastAssistant: { messageId: string; text: string } | null = null;
	for (const item of trace.canonicalItems) {
		if (item.kind === "assistant_message") {
			lastAssistant = { messageId: item.sourceSpan.sourceLocator, text: item.text };
			continue;
		}
		if (
			item.kind === "structured_user_decision" ||
			item.kind === "plan_lifecycle_event" ||
			item.kind === "tool_rejection_event"
		) {
			lastAssistant = null;
			continue;
		}
		if (item.kind !== "user_prompt") continue;
		const locator = agent === "codex" ? messageId.replace(/^(line-\d+)@[0-9a-f]{16}$/u, "$1") : messageId;
		if (
			promptLocator(agent, item.nativeMessageId ?? item.sourceSpan.sourceLocator, item.sourceSpan.startLine) ===
			locator
		)
			return lastAssistant;
		lastAssistant = null;
	}
	return null;
}

/** 看板注入账本里的一条记录，换成这个模块认的说法。能不能重发照看板自己的口径。 */
export function toHostMessageDeliveryReport(
	record: TaskMessageInjectionRecord,
	nativeAcceptance: string | null = null,
): HostMessageDeliveryReport {
	return { ...classifyInjectionRecordDelivery(record), nativeAcceptance };
}

function classifyInjectionRecordDelivery(record: TaskMessageInjectionRecord): HostMessageDeliveryReport {
	const detail = record.terminal_delivery_failure_reason
		? `${record.terminal_delivery_status}（${record.terminal_delivery_failure_reason}）`
		: record.terminal_delivery_status;
	if (record.terminal_delivery_status === "delivered_and_submit_confirmed")
		return { outcome: "reported_delivered", detail };
	if (record.terminal_delivery_status === "delivery_failed")
		return {
			outcome: isTaskMessageInjectionRecordPossiblyDelivered(record) ? "possibly_delivered" : "definitely_failed",
			detail,
		};
	if (
		record.terminal_delivery_status === "accepted_pending_submit_confirmation" &&
		isTaskMessageInjectionRecordGatedUntilAgentIdle(record) &&
		!record.agent_idle_gate_passed_at
	)
		return { outcome: "still_queued", detail: `${detail}，在等对方空闲` };
	return { outcome: "possibly_delivered", detail };
}

/** 与原话同样的处理：遮盖凭据、统一换行、去首尾空白。 */
export function normalizeDeliveryBodyLikeParsedUtterance(text: string): string {
	return redactSecrets(text.replace(/\r\n?/gu, "\n")).text.trim();
}

export interface KanbanHostAccessDependencies
	extends Pick<UserIntentHostAccess, "queryTaskCreatorCategory" | "sendProgramMessage"> {
	/** 看板对这条注入记录有没有原生的接受证据；口径用看板消息命令自己的，由命令层传进来。 */
	describeNativeAcceptance(record: TaskMessageInjectionRecord): string | null;
}

export function createKanbanHostAccess(dependencies: KanbanHostAccessDependencies): UserIntentHostAccess {
	return {
		queryTaskCreatorCategory: dependencies.queryTaskCreatorCategory,
		sendProgramMessage: dependencies.sendProgramMessage,

		async deviceLabel() {
			const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null);
			return (identity?.displayName || hostname() || "this-device").replace(/\s+/gu, "-");
		},

		async listWorkspaces() {
			return await listWorkspaceIndexEntries();
		},

		async listTaskCards(workspaceId) {
			const board = await loadWorkspaceBoardById(workspaceId);
			const cards: HostTaskCard[] = [];
			for (const column of board.columns)
				for (const card of column.cards)
					cards.push({
						workspaceId,
						taskId: card.id,
						taskCreatedAt: card.createdAt,
						inplace: card.worktreeMode === "inplace",
						initialPrompt: card.prompt.trim(),
						fromIndependentTaskDraft: !!card.independentTaskCreationProvenance,
						columnId: column.id,
						isShelved: card.taskShelvingState?.isShelved === true,
						executionOnOtherDevice: isTaskCardMovedOutToPeerInstance(card),
						mainSessionId: resolveMainTaskConversationSessionId(card),
					});
			return cards;
		},

		async listSessions(workspaceId) {
			const cards = await this.listTaskCards(workspaceId);
			const cardByTaskId = new Map(cards.map((card) => [card.taskId, card]));
			const sessions = new Map<string, HostSession>();
			const add = (session: HostSession) => {
				const key = `${session.agent}\n${session.nativeSessionId}`;
				const existing = sessions.get(key);
				// 同一个原生会话在两处都登记过时，留信息更全的那条。
				if (!existing || (!existing.transcriptPath && session.transcriptPath)) sessions.set(key, session);
				else if (
					session.agent === "codex" &&
					session.transcriptPath &&
					existing.transcriptPath !== session.transcriptPath
				) {
					existing.otherTranscriptPaths ??= [];
					existing.otherTranscriptPaths.push(session.transcriptPath);
				}
			};
			const persisted = await loadPersistedWorkspaceSessionsById(workspaceId);
			for (const [kanbanSessionId, summary] of Object.entries(persisted)) {
				const identity = summary.agentNativeConversationSessionIdentity;
				if (!identity) continue;
				const card = cardByTaskId.get(summary.taskConversationSessionMetadata?.workspaceTaskId ?? kanbanSessionId);
				add({
					workspaceId,
					kanbanSessionId,
					task: card ? { taskId: card.taskId, taskCreatedAt: card.taskCreatedAt } : null,
					agent: identity.sourceAgentId,
					nativeSessionId: identity.nativeSessionId,
					transcriptPath: identity.transcriptPath,
				});
			}
			// 会话记录只留每个会话最新的原生身份；续接或分叉之前用过的那些，在每日统计的来源清单里还有。
			const statistics = await readDailyWorkProgressStatisticsStore(
				join(getRuntimeHomePath(), "daily-work-progress-statistics", "confirmed-work-progress-statistics.json"),
			).catch(() => null);
			for (const source of Object.values(statistics?.nativeSourcesByIdentityKey ?? {})) {
				if (source.workspaceId !== workspaceId) continue;
				add({
					workspaceId,
					kanbanSessionId: source.kanbanConversationSessionId ?? null,
					task: { taskId: source.taskId, taskCreatedAt: source.taskIncarnationCreatedAtEpochMs },
					agent: source.sourceAgentId,
					nativeSessionId: source.nativeSessionId,
					transcriptPath: source.transcriptPath,
				});
			}
			return [...sessions.values()];
		},

		async liveSessionStartedAt(workspaceId, sessionId) {
			const summary = (await loadPersistedWorkspaceSessionsById(workspaceId))[sessionId];
			return summary && resolveSessionFacets(summary).liveness === "live" ? (summary.startedAt ?? null) : null;
		},

		codexTranscripts: {
			listFiles: listCodexTranscriptFiles,
			jsonlPath: codexTranscriptJsonlPath,
			nativeStorageRoot: codexTranscriptNativeStorageRoot,
			matchesIdentity: codexTranscriptMetadataMatchesPersistentMainConversation,
		},

		async statTranscript(session, exactPath) {
			if (!session.transcriptPath && session.agent !== "antigravity") return null;
			try {
				const path =
					session.agent === "antigravity" ? await verifiedAntigravityPath(session) : session.transcriptPath;
				if (!path) return null;
				const stats =
					session.agent === "codex"
						? await statCodexTranscriptReadSource(path, exactPath ? undefined : session.nativeSessionId)
						: await stat(path);
				return { sizeBytes: stats.size, modifiedAtMs: stats.mtimeMs };
			} catch {
				return null;
			}
		},

		async readTranscript(session, exactPath): Promise<HostTranscriptRead> {
			if (!session.transcriptPath && session.agent !== "antigravity")
				return { status: "unreadable", reason: "看板没有记下这个会话的转录位置" };
			try {
				if (session.agent === "codex" && session.transcriptPath)
					return exactPath
						? await readExactCodexFile(session.transcriptPath, session.nativeSessionId)
						: await readCodexFile(session.transcriptPath, session.nativeSessionId);
				const path =
					session.agent === "antigravity" ? await verifiedAntigravityPath(session) : session.transcriptPath;
				if (!path) return { status: "unreadable", reason: "Antigravity 原生转录路径或会话身份无法核验" };
				const stats = await stat(path);
				if (stats.size > MAXIMUM_TRANSCRIPT_BYTES)
					return { status: "unreadable", reason: "转录超过一次能读的大小上限" };
				let jsonlText = await readFile(path, "utf8");
				const tail = jsonlText.slice(jsonlText.lastIndexOf("\n") + 1);
				const incomplete = session.agent === "antigravity" && tail.trim() && !parseTranscriptJsonRecord(tail);
				if (incomplete) jsonlText = jsonlText.slice(0, -tail.length);
				return {
					status: "read",
					jsonlText,
					sourcePath: path,
					...(incomplete ? { incompleteReason: "Antigravity 转录末行不完整" } : {}),
					sizeBytes: stats.size,
					modifiedAtMs: stats.mtimeMs,
				};
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				return {
					status: "unreadable",
					reason: code === "ENOENT" ? "转录文件不在了" : `读转录出错：${describeError(error)}`,
				};
			}
		},

		async followContinuation(session) {
			if (session.agent !== "claude" || !session.transcriptPath) return null;
			return await followClaudeCodeConversationContinuedInChainFromTranscript({
				transcriptPath: session.transcriptPath,
			}).catch(() => null);
		},

		parsingVersions: () => ({ parserVersion: DSCC_PARSER_VERSION, redactionPolicyVersion: REDACTION_POLICY_VERSION }),

		supportsAgent: (agent) => AGENTS_WITH_VERIFIED_TRANSCRIPT_SHAPES.includes(agent),

		parseTranscript: parseUserInputsWithSessionContextCore,

		findAssistantTextBeforeUserMessage: findAssistantTextBeforeUserMessageWithSessionContextCore,

		normalizeDeliveryBody: normalizeDeliveryBodyLikeParsedUtterance,

		deliveryRevision: sessionDeliveryRevision,
		async listDeliveries(workspaceId, kanbanSessionIds) {
			const { entries, unreadableReason } = await readSessionDeliveryRecords(workspaceId, kanbanSessionIds);
			const sessions = new Map<string, QueuedTaskPromptDeliveryEntry[]>();
			for (const entry of entries) {
				const bucket = sessions.get(entry.taskId) ?? [];
				bucket.push(entry);
				sessions.set(entry.taskId, bucket);
			}
			return {
				deliveries: entries.map(toHostDeliveryRecord),
				unreadableReason,
				bindSession(session) {
					if (!session.kanbanSessionId || !session.task || session.workspaceId !== workspaceId) return;
					const rows = sessions.get(session.kanbanSessionId);
					if (!rows?.length) return;
					const index = indexSessionProvenance(
						{
							...session.task,
							sessionId: session.kanbanSessionId,
							nativeSessionId: session.nativeSessionId,
							agentId: session.agent,
						},
						rows,
					);
					return (agent, jsonlText, path) => parseUserInputsWithSessionContextCore(agent, jsonlText, path, index);
				},
			};
		},

		async readProgramMessageDelivery(input) {
			const records = await readTaskMessageInjectionLedger(
				getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(input.workspace.workspaceId)),
			);
			const record = findTaskMessageInjectionRecord(records, input.taskId, input.idempotencyKey);
			return record ? toHostMessageDeliveryReport(record, dependencies.describeNativeAcceptance(record)) : null;
		},

		rejectTextCarryingQuotaInformation(text) {
			const scan = scanOutboundWorkingAgentPromptForQuotaLeakage(text);
			return scan.allowed ? null : "含额度或用量信息";
		},
	};
}

/**
 * 只消费本机运行时已提交的本人证据。读取不到不能推断已取消、未送达或允许重发。
 * 多问共用一次处理记录，逐题核对后整组交给原话模块去重，不从投递回显补正文。
 */
export async function collectCockpitRecord(
	storage: RecordsStorage,
	recordId: string,
	readEvidence: ReadCockpitEvidence = readCockpitEvidenceByRecordId,
): Promise<
	"collected" | "duplicate" | "unavailable" | "missing_instance" | "ignored" | "invalid" | "filtered" | "conflict"
> {
	const evidence = readEvidence(recordId);
	if (!evidence) return "unavailable";
	const { actor, receipt, action, answers } = evidence;
	const fields = browserRecordSchema.shape;
	if (
		actor.kind !== "browser" ||
		!fields.browserSessionId.safeParse(actor.sessionId).success ||
		!fields.channel.safeParse(receipt.channel).success ||
		!fields.recordedAt.safeParse(receipt.recordedAt).success ||
		![recordId, receipt.requestId, receipt.itemId, receipt.occurrenceId, receipt.revision].every(
			(id) => fields.recordId.safeParse(id).success,
		) ||
		receipt.recordId !== recordId ||
		receipt.requestId !== action.requestId ||
		receipt.itemId !== action.itemId ||
		receipt.occurrenceId !== action.occurrenceId ||
		receipt.revision !== action.expectedRevision ||
		receipt.kind !== action.kind ||
		receipt.channel !== action.channel
	)
		return "invalid";
	if (receipt.missingInstanceId && actor.instanceId?.trim()) return "invalid";
	if (action.kind !== "answer" && action.kind !== "comment") {
		const expected = action.kind === "cancelUnreceived" ? "cancelled" : "recorded";
		return !answers.length && receipt.result === expected ? "ignored" : "invalid";
	}
	// 被终端答复取代只改变最终采用的答案，不会抹掉本人已提交的那句话。
	if (receipt.result !== "recorded" && !(action.kind === "answer" && receipt.result === "superseded"))
		return "invalid";
	const entries: BrowserRecord["entries"] = [];
	// 选择依据原始选项核验。当前驾驶舱无自由文字的撰写记录，保留引文，不推断整条键入。
	if (action.kind === "comment") {
		if (answers.length) return "invalid";
		if (
			action.point !== undefined &&
			(!action.point ||
				!action.partId?.trim() ||
				![action.point.x, action.point.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1))
		)
			return "invalid";
		entries.push(
			action.voiceInput
				? { text: action.text, voice: true, composed: action.voiceInput.composed }
				: { text: action.text, composed: true },
		);
	} else {
		if (!answers.length || action.orderedQuestionAnswers.length !== answers.length) return "invalid";
		for (const [index, question] of answers.entries()) {
			const given = action.orderedQuestionAnswers[index];
			const options = new Map(question.options.map((o) => [o.optionId, o.label]));
			if (
				!given ||
				!question.question.trim() ||
				options.size !== question.options.length ||
				question.options.some((o) => !o.optionId.trim() || !o.label.trim()) ||
				given.freeformText !== question.text ||
				given.selectedOptionIds.length !== question.labels.length ||
				new Set(given.selectedOptionIds).size !== given.selectedOptionIds.length ||
				given.selectedOptionIds.some((id, i) => options.get(id) !== question.labels[i])
			)
				return "invalid";
			entries.push({
				text: question.text ?? "",
				composed: true,
				question: {
					itemId: receipt.itemId,
					occurrenceId: receipt.occurrenceId,
					revision: receipt.revision,
					questionId: action.questionId,
					decisionQuestionId: given.decisionQuestionId,
					text: question.question,
					optionIds: question.options.map((o) => o.optionId),
					selectedOptionIds: [...given.selectedOptionIds],
					options: question.options.map((o) => o.label),
					selected: [...question.labels],
				},
			});
		}
	}
	const commentTarget =
		action.kind === "comment"
			? {
					itemId: receipt.itemId,
					occurrenceId: receipt.occurrenceId,
					revision: receipt.revision,
					questionId: action.questionId,
					partId: action.partId,
					parentId: action.parentId,
					question: evidence.question,
				}
			: undefined;
	// 归属缺失时不能构造可落盘记录，仍须按原话的规则识别损坏的答卷和评论。
	if (receipt.missingInstanceId || !actor.instanceId?.trim()) {
		if (!fields.commentTarget.safeParse(commentTarget).success || !fields.entries.safeParse(entries).success)
			return "invalid";
		if (
			action.kind === "answer" &&
			new Set(entries.map((e) => e.question?.decisionQuestionId)).size !== entries.length
		)
			return "invalid";
		return "missing_instance";
	}
	try {
		const added = await collectBrowserRecord(
			storage,
			{
				v: BROWSER_UTTERANCE_SCHEMA_VERSION,
				...(action.kind === "answer" ? { answerPrompt: evidence.question } : {}),
				...(commentTarget ? { commentTarget } : {}),
				instanceId: actor.instanceId,
				openedFromInstanceId: actor.openedFromInstanceId,
				recordId,
				browserSessionId: actor.sessionId,
				recordedAt: receipt.recordedAt,
				channel: receipt.channel,
				kind: action.kind,
				entries,
			},
			{
				actor: "verified_browser",
				sessionId: actor.sessionId,
				rejectText: (text) =>
					!scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed || containsQuotaPercentage(text),
			},
		);
		return added ? "collected" : "duplicate";
	} catch (error) {
		if (error instanceof BrowserRecordError) return error.reason;
		throw error;
	}
}

/** 只有不存在才从头读。游标的版本、确认号和记录号都由驾驶舱核对。 */
async function readCockpitCursor(path: string): Promise<string | null> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
	const cursor: unknown = JSON.parse(raw);
	if (typeof cursor !== "string" || !cursor.length) throw new Error("驾驶舱游标损坏");
	return cursor;
}

export class CockpitCollectionBusy extends Error {}

// 进度展示以当前本机运行目录分隔，身份库损坏时也要能读到暂停提示。此路径不作游标。
export function cockpitProgressPath(storage: RecordsStorage) {
	return recordsPaths.cockpitProgress(storage.rootDirectory, sha256Hex(getRuntimeHomePath()));
}

/**
 * 仅供本机运行时补读。驾驶舱锁只围住取页和可能的首次确认索引升级。
 * 每条分别持有本机游标锁。原话落盘后若中断，重读同一条时由原话库按记录号判重。
 */
export async function collectConfirmedCockpitRecords(
	storage: RecordsStorage,
	stopped: () => boolean = () => false,
	onMissingInstance?: () => void,
) {
	const report = { caughtUp: false, collected: 0, duplicate: 0, ignored: 0, missing_instance: 0, filtered: 0 };
	let failure = "驾驶舱实例身份或补读进度不可读";
	try {
		const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
		// 本机尚未初始化时也可能已有留中记录。身份建立后允许重读，绝不据此回填旧记录。
		const source = identity ? `instance:${identity.persistentKanbanInstanceId}` : `directory:${getRuntimeHomePath()}`;
		const path = recordsPaths.cockpitCursor(storage.rootDirectory, sha256Hex(source));
		pages: while (!stopped()) {
			failure = "驾驶舱确认号不连续、游标不匹配或证据不可读";
			let cursor = await readCockpitCursor(path);
			if (!(await fileExists(handlingDirectory()))) {
				if (cursor !== null) throw new Error(failure);
				report.caughtUp = true;
				break;
			}
			const page = await withRecordLock(async () => listConfirmedCockpitRecords({ afterCursor: cursor }), 0);
			if (page.records.length) {
				failure = "原话目录不可用或记录格式不支持";
				await ensureRecordsRoot(storage);
			}
			for (const record of page.records) {
				if (stopped()) return report;
				failure = "驾驶舱补读进度不可读";
				const saved = await storage.withFileLock(path, async () => {
					if ((await readCockpitCursor(path)) !== cursor) return false;
					if (stopped()) return false;
					failure = "驾驶舱本人证据不可用、内容不一致或原话未能保存";
					const outcome = await collectCockpitRecord(storage, record.recordId);
					if (outcome === "unavailable" || outcome === "invalid" || outcome === "conflict")
						throw new Error(failure);
					failure = "驾驶舱补读游标未能保存";
					await writeJsonFileAtomic(path, record.cursor, storage.rootDirectory);
					report[outcome]++;
					if (outcome === "missing_instance" && report.missing_instance === 1) onMissingInstance?.();
					return true;
				});
				if (!saved) continue pages;
				cursor = record.cursor;
			}
			if (!page.hasMore) {
				report.caughtUp = true;
				break;
			}
		}
		return report;
	} catch (error) {
		// 私有库的解析异常可能带原文，错误出口只返回固定的步骤提示。
		const code = (error as NodeJS.ErrnoException | null)?.code;
		if (
			error instanceof RecordsLockTimeout ||
			code === "ELOCKED" ||
			code === "SQLITE_BUSY" ||
			code === "SQLITE_LOCKED"
		)
			throw new CockpitCollectionBusy("驾驶舱或原话库正在写入，稍后从原进度重试。");
		throw new Error(`${failure}，补读已停止，未越过出错记录。`);
	}
}
