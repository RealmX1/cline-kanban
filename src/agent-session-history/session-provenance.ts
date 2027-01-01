import { createHash } from "node:crypto";
import { parseProgrammaticPromptInjectionProvenanceBlock } from "deterministic-session-context-core/core";
import type { MessageProvenance, QueuedTaskPromptDeliveryEntry } from "../core/api-contract";
import {
	deliveredMessageText,
	projectDeliveryOrigin,
	resolveManagedTaskPromptDeliveryMetadata,
} from "../core/managed-task-prompt-delivery";
import { buildMergedQueuedTaskPromptDeliveryText } from "../core/queued-task-prompt-delivery-merge";
import {
	listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching,
	normalizeSubmittedPromptTextForReceiptEquality,
} from "../core/submitted-prompt-text-receipt-equality";
import { readSessionDeliveryRecords, sessionDeliveryRevision } from "../state/session-delivery-records";
import { isKanbanProgramMessage } from "../user-intent-records/programmatic-message-markers";
import { parseTranscriptJsonRecord } from "./bounded-agent-transcript-reader";
import { CODEX_INPUT_EVENT_GAP_MS, type CodexUserMessageAcceptance } from "./codex-user-message-acceptance";

type Entry = QueuedTaskPromptDeliveryEntry;

interface SessionScope {
	sessionId: string;
	taskId: string;
	taskCreatedAt?: number;
	nativeSessionId?: string;
	agentId: string;
}

export interface SessionPrompt {
	text: string;
	// DSCC 已剥离工作区前言时，用原文核实登记。只有经核验的题面片段可继承作者。
	wrappedText?: string;
	explicitInput?: boolean;
	timestamp: number | null;
	nativeMessageId?: string;
	codexAcceptance?: CodexUserMessageAcceptance;
	turnId?: string;
	ambiguous?: boolean;
	serializedRecord?: string;
	segmentThreadId?: string | null;
	forceProgrammatic?: boolean;
}

interface Candidate {
	entry: Entry;
	parts: Entry[];
	acceptanceIds: string[];
}

export interface SessionProvenance {
	revision: string;
	isVoiceDelivery?: (id: string) => boolean;
	resolve: (input: SessionPrompt) => MessageProvenance;
}

export function nativeOrigin(
	author: MessageProvenance["initiator"],
	evidence: MessageProvenance["evidence"] = "native",
): MessageProvenance {
	return { author, initiator: author, method: "native", evidence };
}

// 缺证和冲突不能降级成真人输入。历史声明只能排除机器消息，不允许文本自证授权。
export function unboundOrigin(text: string, forceProgrammatic = false): MessageProvenance {
	if (/^(?:\[Agent(?: · [a-zA-Z0-9_-]{1,40})?\]|【跨实例消息｜来自 [^\n]+ 的 agent】)\r?\n/u.test(text.trimStart())) {
		return nativeOrigin("agent", "legacy_marker");
	}
	if (/^【跨实例消息｜来自 /u.test(text.trimStart())) return nativeOrigin("unknown", "forwarded");
	if (
		forceProgrammatic ||
		isKanbanProgramMessage(text.trimStart()) ||
		parseProgrammaticPromptInjectionProvenanceBlock(text)
	) {
		return nativeOrigin("programmatic", "legacy_marker");
	}
	return nativeOrigin("unknown", "missing");
}

function entryMatchesScope(entry: Entry, scope: SessionScope) {
	if (entry.taskId !== scope.sessionId || (entry.workspaceTaskId && entry.workspaceTaskId !== scope.taskId))
		return false;
	const created = entry.targetTaskCreatedAt ?? entry.programmaticInjectionLedgerReceiptLink?.waitTarget?.taskCreatedAt;
	if (
		scope.taskCreatedAt !== undefined &&
		(created === undefined ? entry.enqueuedAt < scope.taskCreatedAt : created !== scope.taskCreatedAt)
	)
		return false;
	const meta = resolveManagedTaskPromptDeliveryMetadata(entry);
	const receipt = meta.terminalDeliveryReceipt;
	const nativeIds = [
		entry.targetNativeSessionId,
		meta.targetNativeSessionId,
		receipt?.nativeInputAcceptance?.nativeSessionId,
		receipt?.codexNativePromptDeliveryEvidence?.nativeSessionId,
	];
	return !nativeIds.some((id) => id && id !== scope.nativeSessionId);
}

function acceptedKeys(entry: Entry): string[] {
	const receipt = resolveManagedTaskPromptDeliveryMetadata(entry).terminalDeliveryReceipt;
	const keys: string[] = [];
	const acceptance = receipt?.nativeInputAcceptance;
	if (acceptance) {
		keys.push(acceptance.eventId);
		const prefix = `codex:${acceptance.nativeSessionId}:`;
		if (acceptance.eventId.startsWith(prefix)) {
			const [turn, item, ...extra] = acceptance.eventId.slice(prefix.length).split(":");
			if (turn && item && !extra.length) keys.push(item);
		}
	}
	if (receipt?.codexNativePromptDeliveryEvidence) {
		const { nativeSessionId, nativeTurnId, nativeUserMessageId } = receipt.codexNativePromptDeliveryEvidence;
		keys.push(nativeUserMessageId, `codex:${nativeSessionId}:${nativeTurnId}:${nativeUserMessageId}`);
	}
	return keys;
}

/** 索引只活在同一份会话读取中。原生接受 ID 优先，旧消息按同代投递和实际接受窗保守补证。 */
export function indexSessionProvenance(
	scope: SessionScope,
	entries: readonly Entry[],
	revision = "local",
	incomplete = false,
): SessionProvenance {
	const rows = entries.filter((entry) => entryMatchesScope(entry, scope));
	const byId = new Map(rows.map((entry) => [entry.queueEntryId, entry]));
	const byText = new Map<string, Candidate[]>();
	const byStartupDigest = new Map<string, Candidate[]>();
	const byEvent = new Map<string, Candidate[]>();
	let coverageStart = Number.POSITIVE_INFINITY;
	for (const entry of rows) {
		if (!entry.deliveryAttemptCount || entry.managedDelivery?.matchedHumanNativeInput) continue;
		const ids = entry.mergedDeliveryIds ?? [entry.queueEntryId];
		if (ids[0] !== entry.queueEntryId) continue;
		const parts = ids.flatMap((id) => byId.get(id) ?? []);
		if (
			parts.length !== ids.length ||
			parts.some((part) => part.dispatchIdempotencyKey !== entry.dispatchIdempotencyKey)
		)
			continue;
		const text = parts.length === 1 ? deliveredMessageText(entry) : buildMergedQueuedTaskPromptDeliveryText(parts);
		const key = normalizeSubmittedPromptTextForReceiptEquality(text);
		if (!key) continue;
		const candidates = byText.get(key) ?? [];
		const candidate = { entry, parts, acceptanceIds: acceptedKeys(entry) };
		if (entry.startupWireSha256) {
			const existing = byStartupDigest.get(entry.startupWireSha256) ?? [];
			existing.push(candidate);
			byStartupDigest.set(entry.startupWireSha256, existing);
		}
		candidates.push(candidate);
		for (const id of candidate.acceptanceIds) {
			// Antigravity 的首发证据来自本地步骤表。rewind 后会复用序号，不能作为消息主键。
			if (scope.agentId === "antigravity" && id === `antigravity:${scope.nativeSessionId}:steps:0`) continue;
			const previous = byEvent.get(id);
			if (previous) previous.push(candidate);
			else byEvent.set(id, [candidate]);
		}
		byText.set(key, candidates);
		if (entry.deliveryState === "settled_delivered") coverageStart = Math.min(coverageStart, entry.enqueuedAt);
	}

	return {
		revision,
		isVoiceDelivery: (id) => byId.get(id)?.voiceInput?.composed === false,
		resolve(prompt) {
			const { text, timestamp, nativeMessageId, segmentThreadId } = prompt;
			const fallback = unboundOrigin(text, prompt.forceProgrammatic);
			// 分页中只有当前段的 segmentThreadId 是 null，父段可能和当前段共用原生 ID。
			if (segmentThreadId) return fallback;
			const keys = listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching(text, {
				agentId: scope.agentId,
			});
			if (prompt.wrappedText) keys.push(normalizeSubmittedPromptTextForReceiptEquality(prompt.wrappedText));
			const matches = [
				...new Set(
					keys.flatMap((key) => [
						...(byText.get(key) ?? []),
						...(byStartupDigest.size
							? (byStartupDigest.get(createHash("sha256").update(key).digest("hex")) ?? [])
							: []),
					]),
				),
			];
			if (prompt.ambiguous && matches.length) return nativeOrigin("unknown", "ambiguous");
			const nativeIds = new Set<string>();
			const remember = (id: string) => {
				nativeIds.add(id);
				if (scope.nativeSessionId) nativeIds.add(`${scope.agentId}:${scope.nativeSessionId}:${id}`);
			};
			const accepted = prompt.codexAcceptance;
			// Codex 的 response_item.id 是消息 ID，UserMessage.id 是另一条接受事件的 ID。
			// 只允许同次连续信封的写盘时差。若正文或另一信封有明确回合，均须与回执一致。
			if (
				accepted &&
				(accepted.thread !== scope.nativeSessionId ||
					timestamp === null ||
					!Number.isFinite(timestamp) ||
					!Number.isFinite(accepted.time) ||
					accepted.time < timestamp ||
					accepted.time - timestamp > CODEX_INPUT_EVENT_GAP_MS ||
					(accepted.envelopeTurn && accepted.turn !== accepted.envelopeTurn) ||
					(accepted.text !== text && accepted.text !== prompt.wrappedText) ||
					(prompt.turnId && accepted.turn !== prompt.turnId))
			)
				return nativeOrigin("unknown", "ambiguous");
			const turnId = prompt.turnId ?? accepted?.turn;
			for (const id of [nativeMessageId, accepted?.envelopeId, accepted?.id]) {
				if (!id) continue;
				remember(id);
				if (scope.agentId === "codex" && turnId && scope.nativeSessionId)
					nativeIds.add(`codex:${scope.nativeSessionId}:${turnId}:${id}`);
			}
			if (byEvent.size && prompt.serializedRecord)
				remember(createHash("sha256").update(prompt.serializedRecord).digest("hex"));
			const bound = [...new Set([...nativeIds].flatMap((id) => byEvent.get(id) ?? []))];
			// 同一个原生事件出现不同内容，不能再按时间猜一个同文候选。尤其不能回落到普通键入。
			if (bound.some((candidate) => !matches.includes(candidate))) return nativeOrigin("unknown", "ambiguous");
			if (matches.length) {
				const candidates = bound.length
					? bound
					: matches.filter(({ entry }) => {
							if (timestamp === null || !Number.isFinite(timestamp)) return false;
							const start = entry.lastAttemptedAt ?? entry.enqueuedAt;
							return timestamp >= start - 1000 && timestamp <= (entry.settledAt ?? start + 300_000) + 1000;
						});
				const candidate = candidates[0];
				if (
					candidates.length !== 1 ||
					!candidate ||
					incomplete ||
					candidate.parts.some((part) => part.deliveryState !== "settled_delivered")
				)
					return nativeOrigin("unknown", "ambiguous");
				const matchesWire =
					candidate.entry.startupWireSha256 !== undefined &&
					candidate.entry.startupWireSha256 ===
						createHash("sha256").update(normalizeSubmittedPromptTextForReceiptEquality(text)).digest("hex");
				if (candidate.entry.startupWireSha256 && !matchesWire) {
					// 仅凭时间窗和裸正文不能确认实际上附加了启动指导的那次输入。
					if (
						prompt.wrappedText
							? candidate.entry.startupWireSha256 !==
								createHash("sha256")
									.update(normalizeSubmittedPromptTextForReceiptEquality(prompt.wrappedText))
									.digest("hex")
							: !bound.length
					)
						return nativeOrigin("unknown", "ambiguous");
				}
				const origin = projectDeliveryOrigin(candidate.parts, text, matchesWire);
				// 三段观察器别名与四段接受键可分别来自两种信封。实际的线程或回合冲突始终拒绝。
				const precise = candidate.acceptanceIds.filter((id) => /^codex:[^:]+:[^:]+:[^:]+$/u.test(id));
				if (
					turnId &&
					(precise.some((id) => !id.startsWith(`codex:${scope.nativeSessionId}:${turnId}:`)) ||
						(accepted && precise.length && !precise.some((id) => nativeIds.has(id))))
				)
					return nativeOrigin("unknown", "ambiguous");
				if (!bound.length) {
					// ACP 等部分通道没有可与 JSONL 对照的消息 ID。只接受同一原生会话、唯一投递窗、已确认的提交。
					const meta = resolveManagedTaskPromptDeliveryMetadata(candidate.entry);
					const confirmed = meta.terminalDeliveryReceipt?.status.startsWith("delivered_");
					const target =
						candidate.entry.targetNativeSessionId ??
						meta.targetNativeSessionId ??
						meta.terminalDeliveryReceipt?.nativeInputAcceptance?.nativeSessionId;
					const step =
						scope.agentId === "antigravity" && prompt.serializedRecord
							? parseTranscriptJsonRecord(prompt.serializedRecord)
							: null;
					const first =
						step?.step_index === 0 &&
						step.source === "USER_EXPLICIT" &&
						step.type === "USER_INPUT" &&
						step.status === "DONE" &&
						meta.messageType === "session_startup" &&
						candidate.acceptanceIds.length === 1 &&
						candidate.acceptanceIds[0] === `antigravity:${target}:steps:0`;
					if (
						(candidate.acceptanceIds.length && !first) ||
						((origin.author === "human" || origin.author === "mixed") &&
							(!confirmed || !target || target !== scope.nativeSessionId))
					)
						return nativeOrigin("unknown", "ambiguous");
				}
				if (prompt.forceProgrammatic && origin.author === "human") return nativeOrigin("unknown", "ambiguous");
				return { ...origin, binding: bound.length ? "native_event" : "delivery_window" };
			}
			if (fallback.evidence !== "missing" || incomplete) return fallback;
			// 只在本会话已有确定投递覆盖且原生记录有输入证据时采用。不能仅凭角色和时间授权。
			if (
				scope.nativeSessionId &&
				prompt.explicitInput &&
				!prompt.wrappedText &&
				timestamp !== null &&
				timestamp > coverageStart &&
				!/^\s*(?:\/plan\s+)?# Kanban Task Workspace/u.test(text)
			)
				return nativeOrigin("human");
			return fallback;
		},
	};
}

// 同一会话翻页和多次检索只解析一次归档。缓存按真实修订寻址，不跨任务代次和原生身份复用。
const cachedIndexes = new Map<string, SessionProvenance>();
export async function loadSessionProvenance(scope: SessionScope & { workspaceId: string }): Promise<SessionProvenance> {
	const { workspaceId } = scope;
	let revision = await sessionDeliveryRevision(workspaceId, scope.sessionId).catch(() => null);
	for (let attempt = 0; revision && attempt < 2; attempt++) {
		const key = JSON.stringify([scope, revision]);
		const found = cachedIndexes.get(key);
		if (found) return found;
		const { entries, unreadableReason } = await readSessionDeliveryRecords(workspaceId, [scope.sessionId]);
		const after = await sessionDeliveryRevision(workspaceId, scope.sessionId).catch(() => null);
		if (revision !== after) {
			revision = after;
			continue;
		}
		if (unreadableReason) break;
		const result = indexSessionProvenance(scope, entries, revision);
		// 超长会话不常驻内存。缓存中的原文按最多 16 个会话、每个 1 MiB 限制。
		if (entries.reduce((bytes, entry) => bytes + Buffer.byteLength(entry.text), 0) <= 1024 * 1024) {
			if (cachedIndexes.size >= 16) cachedIndexes.delete(cachedIndexes.keys().next().value ?? "");
			cachedIndexes.set(key, result);
		}
		return result;
	}
	// 底层文件没有变化时，归档也可能短暂读不出来。禁止健康读取复用这一次空归因。
	return indexSessionProvenance(scope, [], degradedDeliveryRevision(revision ?? "unavailable"), true);
}

export function degradedDeliveryRevision(revision: string) {
	return `degraded:${revision}`;
}
