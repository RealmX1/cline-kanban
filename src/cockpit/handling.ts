import { randomUUID } from "node:crypto";
import {
	displayReceipt,
	getRequest,
	lastExclusiveRequest,
	pendingAnswerWrites,
	recentReceiptEntries,
	storeEvidence,
	updateReceipt,
	withRecordLock,
} from "./records";

export { readHandlingRecords } from "./records";

import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";

import type {
	CockpitAction,
	CockpitDraft,
	CockpitEvidence,
	CockpitItem,
	CockpitReceipt,
	CockpitTarget,
	RuntimeAnswerAgentRaisedPendingUserDecisionRequest,
} from "../core/api-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	readPersistentKanbanInstanceIdentityIfAlreadyCreated,
} from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";

import {
	dismissAgentRaisedPendingUserDecision,
	orderedAnswerValidationError,
	readAgentRaisedPendingUserDecisions,
	saveAgentRaisedPendingUserDecisionAnswerDraft,
	validOptionComments,
} from "../state/agent-raised-pending-user-decision-store";
import { identity, nativeItem } from "./projection";
import {
	enqueueReply,
	protectQuestionEdit,
	questionOwner,
	type ReplyEnqueue,
	reconcileReplies,
	saveQuestionDraft,
	withPendingQuestionWrite,
} from "./questions";
import { assertRegisteredRevision } from "./registry";

export type AnswerNative = (
	workspaceId: string,
	body: RuntimeAnswerAgentRaisedPendingUserDecisionRequest,
	evidence: CockpitEvidence,
) => Promise<{ ok: boolean }>;
function conflict(): never {
	throw new TRPCError({ code: "CONFLICT", message: "事项已变化或操作不可用，请重新核对。" });
}

export function applyHandling(item: CockpitItem, records: readonly CockpitEvidence[], now: number) {
	let pendingReturn: CockpitItem["pendingReturn"];
	const relevant = records.filter(
		(r) =>
			r.receipt.itemId === item.itemId &&
			(r.action.kind === "comment" || r.receipt.occurrenceId === item.occurrenceId),
	);
	for (const { action, receipt, actor } of relevant) {
		if (action.kind === "comment") {
			item.comments.push({
				missingInstanceId: actor.instanceId === null ? true : undefined,
				recordId: receipt.recordId,
				partId: action.partId ?? null,
				point: action.point,
				seenStatus: receipt.seenStatus,
				occurrenceId: receipt.occurrenceId,
				parentId: action.parentId ?? null,
				text: action.text,
				recordedAt: receipt.recordedAt,
				revision: receipt.revision,
			});
		} else if (
			receipt.revision === item.revision &&
			(action.kind === "returnQuestion" ||
				action.kind === "noOpinion" ||
				(item.source === "ask" && action.kind === "answer"))
		) {
			item.section = "handled";
			item.capabilities = item.capabilities.filter((c) => c === "comment");
			item.deliveryOutcome = receipt.deliveryOutcome;
			if (
				item.source === "native" &&
				action.kind === "returnQuestion" &&
				(item.deliveryOutcome === "not_delivered" || item.deliveryOutcome === "unknown")
			)
				item.risk = "标注已留账。若原终端仍在等待，请先退出该提问，再核对回执。";
			item.waitingOn = null;
			item.draft = null;
			item.handlingVersion = receipt.handlingVersion;
			if (item.source === "ask" && item.historical && action.kind === "returnQuestion") {
				item.handling = `已退回后改问，旧版本仅供查阅。原标注 · ${action.text}`;
				continue;
			}
			item.sourceStatus =
				action.kind === "returnQuestion" ? "已退回" : action.kind === "noOpinion" ? "已交回选择权" : "已回答";
			item.handling =
				action.kind === "returnQuestion"
					? `已退回提问方 · ${action.text}`
					: action.kind === "noOpinion"
						? "没意见，由提问方按推荐处理。未授予权限。"
						: receipt.channel === "conversation"
							? "已从对话回答"
							: "已从驾驶舱回答";
			if (action.kind === "answer" && !actor.instanceId) item.missingInstanceId = true;
		} else if (receipt.revision === item.revision && item.section !== "handled") {
			if (action.kind === "acceptAsIs" && item.source === "conflict" && !item.historical) {
				item.handling = "已标注「就这样」，本版不再提醒";
				item.capabilities = item.capabilities.filter((c) => c !== "acceptAsIs");
			}
			item.handlingVersion = receipt.handlingVersion;
			item.revisitAt = "revisitAt" in action ? action.revisitAt : null;
			if (action.kind === "resume") {
				pendingReturn = {
					at: receipt.recordedAt,
					reason: item.source === "ask" && receipt.seenStatus ? "reopen" : "resume",
				};
			}
		}
	}
	if (item.section !== "pending") item.revisitAt = null;
	if (item.revisitAt !== null && item.revisitAt <= now) {
		pendingReturn = { at: item.revisitAt, reason: "due" };
		item.handlingVersion = identity("due", item.handlingVersion);
		item.revisitAt = null;
	}
	if (item.section === "pending" && item.revisitAt !== null) {
		item.section = "held";
		item.capabilities = item.capabilities.filter(
			(c) => c !== "answer" && c !== "hold" && c !== "noOpinion" && c !== "returnQuestion" && c !== "protectEdit",
		);
		item.capabilities.push("resume", "reschedule");
	}
	if (item.section === "pending" && pendingReturn) item.pendingReturn = pendingReturn;
	return item;
}

async function findNative(item: CockpitItem) {
	if (item.source !== "native" || !item.workspaceId) return null;
	const decisions = await readAgentRaisedPendingUserDecisions(item.workspaceId, { requireCompleteRead: true });
	return (
		decisions.find(
			(d) =>
				d.workspaceId === item.workspaceId && nativeItem(d, item.sourceRef.instanceId, 0).itemId === item.itemId,
		) ?? null
	);
}

// 只能在与原子提交相同的锁下修复预登记。没有来源证据的写入保持待核实，绝不触发投递。
export async function recoverHandlingRecords() {
	if (!pendingAnswerWrites().length) return;
	await withRecordLock(async () => {
		for (const pending of pendingAnswerWrites()) {
			const records = await readAgentRaisedPendingUserDecisions(pending.workspace, {
				requireCompleteRead: true,
			}).catch(() => null);
			if (!records) continue;
			const decision = records.find((d) => nativeItem(d, null, 0).itemId === pending.item_id);
			const stored = getRequest(pending.request_id);
			if (!decision || !stored || stored.committed) continue;
			if (decision.cockpitAnswer?.receipt.requestId === pending.request_id) updateReceipt(nativeReceipt(decision));
			else if (
				decision.status === "pending" &&
				nativeItem(decision, null, 0).revision === stored.evidence.receipt.revision
			)
				updateReceipt({
					...stored.evidence.receipt,
					missingInstanceId: undefined,
					result: "cancelled",
					kind: "cancelUnreceived",
					deliveryOutcome: "not_applicable",
				});
		}
	});
}

function nativeReceipt(decision: NonNullable<Awaited<ReturnType<typeof findNative>>>): CockpitReceipt {
	const original = decision.cockpitAnswer?.receipt;
	if (!original) conflict();
	if (original.kind === "returnQuestion") return original;
	return decision.answer?.answerSource === "agent_terminal"
		? { ...original, result: "superseded", deliveryOutcome: "unknown" }
		: { ...original, deliveryOutcome: nativeItem(decision, null, 0).deliveryOutcome };
}

export function refreshArchivedReceipt(decision: NonNullable<Awaited<ReturnType<typeof findNative>>>) {
	if (!decision.cockpitAnswer || decision.cockpitAnswer.action.kind === "returnQuestion") return;
	const receipt = nativeReceipt(decision);
	const record = getRequest(receipt.requestId);
	if (record && !isDeepStrictEqual(record.evidence.receipt, receipt)) updateReceipt(receipt);
}

function validateSubmission(item: CockpitItem, action: Exclude<CockpitAction, { kind: "cancelUnreceived" }>) {
	if (
		!item.capabilities.includes(action.kind) ||
		action.occurrenceId !== item.occurrenceId ||
		action.expectedRevision !== item.revision ||
		(action.questionId ?? null) !== item.questionId ||
		(action.kind !== "comment" && action.expectedHandlingVersion !== item.handlingVersion)
	)
		conflict();
	if (action.kind === "answer" && orderedAnswerValidationError(item.orderedQuestions, action.orderedQuestionAnswers))
		conflict();
	if (
		action.kind === "returnQuestion" &&
		!item.orderedQuestions.some((q) => q.decisionQuestionId === action.decisionQuestionId)
	)
		conflict();
	if (action.kind === "noOpinion") {
		const q = item.orderedQuestions[0];
		if (!q || item.source !== "ask" || !q.recommendation || !validOptionComments(q, action.optionComments))
			conflict();
	}
	if (action.kind === "comment") {
		if (!!action.historical !== !!item.historical) conflict();
		if (
			!action.text.trim() ||
			(action.point && !item.evidence.some((e) => e.partId === action.partId && e.originalKind === "png")) ||
			(action.partId && !item.evidence.some((e) => e.partId === action.partId)) ||
			(action.parentId &&
				!item.comments.some(
					(c) =>
						c.recordId === action.parentId &&
						c.revision === item.revision &&
						c.occurrenceId === item.occurrenceId &&
						c.partId === (action.partId ?? null),
				))
		)
			conflict();
	}
	if (!scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(action)).allowed)
		throw new TRPCError({ code: "BAD_REQUEST", message: "内容包含不能在这里保存的信息。" });
}

// 操作者属于受理这次提交的实例。来源可能属于另一台设备，展示时的只读结果也可能已过期。
// 只在新提交时取得身份。读写失败不阻止处理，不从任务、来源或进程 ID 推断。
async function submittingInstanceId() {
	return (await readOrCreatePersistentKanbanInstanceIdentity().catch(() => null))?.persistentKanbanInstanceId ?? null;
}

export function createHandling(
	load: (target?: CockpitTarget) => Promise<{ items: CockpitItem[] }>,
	answerNative?: AnswerNative,
	enqueue?: ReplyEnqueue,
) {
	async function current(id: string, revision?: string) {
		const item = (await load(revision ? { itemId: id, revision } : undefined)).items.find((i) => i.itemId === id);
		if (!item) conflict();
		return item;
	}
	async function lookup(itemId: string, requestId: string): Promise<CockpitReceipt | null> {
		const record = getRequest(requestId);
		if (!record || record.evidence.receipt.itemId !== itemId) return null;
		if (record.evidence.returnTo && record.committed) {
			await reconcileReplies([record.evidence]);
			return displayReceipt(record.evidence.receipt, record.evidence.actor.instanceId);
		}
		const receipt = displayReceipt(record.evidence.receipt, record.evidence.actor.instanceId);
		if (!record.workspace) return receipt;
		const decisions = await readAgentRaisedPendingUserDecisions(record.workspace, {
			requireCompleteRead: true,
		}).catch(() => null);
		const decision = decisions?.find((r) => r.cockpitAnswer?.receipt.requestId === requestId);
		if (!decision) return record.committed ? receipt : null;
		return displayReceipt(nativeReceipt(decision), record.evidence.actor.instanceId);
	}
	async function handleItem(
		action: CockpitAction,
		sessionId: string,
		openedFromInstanceId?: string,
	): Promise<CockpitReceipt> {
		// 本进程调用可带显式 undefined，持久化与线上 JSON 均省略它，按同一种表示核对原号。
		const serializedAction: CockpitAction = JSON.parse(JSON.stringify(action));
		// 先按本人请求号查询，不依赖该事项仍出现在清单。锁只覆盖本机检查和提交，绝不覆盖恢复或投递。
		await recoverHandlingRecords();
		const before = lastExclusiveRequest(action.itemId);
		const candidate = getRequest(action.requestId)
			? null
			: await current(
					action.itemId,
					action.kind === "cancelUnreceived" || (action.kind === "comment" && action.historical)
						? action.expectedRevision
						: undefined,
				);

		// 读取事项期间，另一次提交可能已经取得了同一请求号。重复请求只能使用原记录。
		let instanceId: string | null = null;
		if (candidate && action.kind !== "cancelUnreceived" && !getRequest(action.requestId)) {
			validateSubmission(candidate, action);
			if (action.kind === "comment" || candidate.source === "ask" || action.kind === "returnQuestion")
				instanceId = await submittingInstanceId();
			else if (action.kind !== "answer")
				instanceId =
					(await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null))
						?.persistentKanbanInstanceId ?? null;
		}

		const prepare = async () => {
			const previous = getRequest(action.requestId);
			if (previous) {
				if (previous.evidence.receipt.itemId !== action.itemId) conflict();
				if (action.kind !== "cancelUnreceived" && !isDeepStrictEqual(previous.evidence.action, serializedAction))
					conflict();
				const receipt = await lookup(action.itemId, action.requestId);
				if (!receipt) throw new TRPCError({ code: "TIMEOUT", message: "原请求的结果仍待核实" });
				return receipt;
			}
			if (action.kind === "cancelUnreceived") {
				const actual = candidate ?? conflict();
				if (actual.occurrenceId !== action.occurrenceId || actual.revision !== action.expectedRevision) conflict();
				const receipt: CockpitReceipt = {
					requestId: action.requestId,
					recordId: randomUUID(),
					itemId: action.itemId,
					occurrenceId: action.occurrenceId,
					revision: action.expectedRevision,
					handlingVersion: action.expectedHandlingVersion,
					channel: action.channel,
					kind: action.kind,
					recordedAt: Date.now(),
					result: "cancelled",
					deliveryOutcome: "not_applicable",
				};
				storeEvidence({
					receipt,
					action,
					actor: { sessionId, instanceId: null, kind: "browser" },
					question: null,
					answers: [],
				});
				return receipt;
			}
			const item = candidate ?? conflict();
			assertRegisteredRevision(item);
			if (item.source === "ask" && action.kind !== "comment") questionOwner(item);
			if (action.kind !== "comment" && lastExclusiveRequest(action.itemId) !== before) conflict();
			const recordedAt = Date.now();
			if ("revisitAt" in action) {
				if (action.revisitAt <= recordedAt || action.revisitAt > 8640000000000000) conflict();
				try {
					new Intl.DateTimeFormat("zh-CN", { timeZone: action.timeZone });
				} catch {
					conflict();
				}
			}
			const recordId = randomUUID();
			const receipt: CockpitReceipt = {
				recordId,
				requestId: action.requestId,
				itemId: item.itemId,
				occurrenceId: item.occurrenceId,
				revision: item.revision,
				handlingVersion: action.kind === "comment" ? item.handlingVersion : identity(recordId),
				kind: action.kind,
				channel: action.channel,
				recordedAt,
				result: "recorded",
				seenStatus:
					item.source === "decision" ||
					(action.kind === "resume" && item.source === "ask" && item.section === "handled")
						? item.sourceStatus
						: undefined,
				deliveryOutcome: action.kind === "answer" ? "pending" : "not_applicable",
			};
			const evidence: CockpitEvidence = {
				receipt,
				action,
				actor: { sessionId, instanceId, openedFromInstanceId, kind: "browser" },
				question: item.question,
				answers:
					action.kind === "answer"
						? action.orderedQuestionAnswers.map((a, index) => {
								const q = item.orderedQuestions[index];
								if (!q || q.decisionQuestionId !== a.decisionQuestionId) conflict();
								return {
									question: q.questionMarkdown,
									options: q.options.map(({ label, optionId }) => ({ label, optionId })),
									labels: a.selectedOptionIds.map(
										(id) => q.options.find((o) => o.optionId === id)?.label ?? conflict(),
									),
									text: a.freeformText,
								};
							})
						: [],
			};
			if (
				action.kind === "returnQuestion" ||
				action.kind === "noOpinion" ||
				(action.kind === "answer" && item.source === "ask")
			) {
				// 先将本人处理和提问方身份固化。任何失败均不得把标注解释成答案或授权。
				receipt.deliveryOutcome = "unknown";
				if (action.kind === "returnQuestion")
					evidence.question =
						item.orderedQuestions.find((q) => q.decisionQuestionId === action.decisionQuestionId)
							?.questionMarkdown ?? null;
				if (item.source === "ask") {
					evidence.returnTo = questionOwner(item);
					storeEvidence(evidence);
				} else {
					const d = await findNative(item);
					if (
						!d?.binding ||
						action.kind !== "returnQuestion" ||
						d.status !== "pending" ||
						nativeItem(d, null, 0).revision !== item.revision
					)
						conflict();
					evidence.returnTo = {
						workspaceId: d.workspaceId,
						taskId: d.binding.workspaceTaskId,
						taskCreatedAt: d.binding.taskCreatedAt,
						sessionId: d.binding.conversationSessionId,
						nativeSessionId: d.nativeConversationSessionId ?? null,
						incarnationId: d.originRuntimeSessionIncarnationId,
					};
					if (
						!(await dismissAgentRaisedPendingUserDecision(
							d.workspaceId,
							d.decisionId,
							recordedAt,
							"kanban_panel",
							evidence,
						))
					)
						conflict();
				}
				return async () => {
					const deliveryOutcome = await enqueueReply(evidence, item, enqueue);
					const updated = { ...receipt, deliveryOutcome };
					await withRecordLock(async () => updateReceipt(updated));
					return displayReceipt(updated, instanceId);
				};
			}
			if (action.kind === "answer") {
				const native = await findNative(item);
				if (
					!answerNative ||
					!native?.binding ||
					native.status !== "pending" ||
					native.decisionKind !== "ordinary_user_question" ||
					nativeItem(native, item.sourceRef.instanceId, 0).revision !== item.revision
				)
					conflict();
				const first = action.orderedQuestionAnswers[0];
				if (!first) conflict();
				// 以原生账本中同一次原子写入的证据为准，不能从投递函数的 ok 反推提交获胜。
				return async () => {
					const submittingId = await submittingInstanceId();
					await answerNative(
						native.workspaceId,
						{
							decisionId: native.decisionId,
							selectedOptionIds: first.selectedOptionIds,
							freeformText: first.freeformText,
							orderedQuestionAnswers: action.orderedQuestionAnswers,
						},
						{ ...evidence, actor: { ...evidence.actor, instanceId: submittingId } },
					);
					const accepted = await lookup(item.itemId, action.requestId);
					if (!accepted && getRequest(action.requestId))
						throw new TRPCError({ code: "TIMEOUT", message: "提交结果尚待核对" });
					if (accepted?.result === "cancelled") return accepted;
					const stored = getRequest(action.requestId);
					if (stored && !isDeepStrictEqual(stored.evidence.action, serializedAction)) conflict();
					return accepted ?? conflict();
				};
			}
			storeEvidence(evidence);
			return displayReceipt(receipt, evidence.actor.instanceId);
		};
		const result = await withRecordLock(prepare);
		return typeof result === "function" ? result() : result;
	}
	async function saveDraft(input: CockpitDraft) {
		if (!scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(input)).allowed)
			throw new TRPCError({ code: "BAD_REQUEST", message: "草稿包含不能在这里保存的信息。" });
		const note = input.returnNote !== undefined;
		if (input.editing) {
			if (note || input.orderedQuestionAnswers.length || !protectQuestionEdit(input)) conflict();
			return true;
		}
		const item = await current(input.itemId);
		if (
			!(note
				? item.capabilities.includes("protectEdit") && item.capabilities.includes("returnQuestion")
				: item.capabilities.includes("answer")) ||
			input.revision !== item.revision ||
			input.occurrenceId !== item.occurrenceId ||
			input.questionId !== item.questionId
		)
			conflict();
		if (note) {
			if (item.source !== "ask" || input.orderedQuestionAnswers.length) conflict();
			return withRecordLock(async () => saveQuestionDraft(input));
		}
		if (item.source === "ask") {
			const q = item.orderedQuestions[0],
				a = input.orderedQuestionAnswers[0];
			if (
				!q ||
				!a ||
				input.orderedQuestionAnswers.length !== 1 ||
				q.decisionQuestionId !== a.decisionQuestionId ||
				!validOptionComments(q, a.optionComments) ||
				new Set(a.selectedOptionIds).size !== a.selectedOptionIds.length ||
				a.selectedOptionIds.some((id) => !q.options.some((o) => o.optionId === id)) ||
				(q.selectionMode === "single" && a.selectedOptionIds.length > 1)
			)
				conflict();
			return withRecordLock(async () => saveQuestionDraft(input));
		}
		const native = await findNative(item);
		if (!native || nativeItem(native, item.sourceRef.instanceId, 0).revision !== item.revision) conflict();
		const saved = await saveAgentRaisedPendingUserDecisionAnswerDraft(native.workspaceId, {
			taskId: native.taskId,
			decisionId: native.decisionId,
			orderedQuestionAnswers: input.orderedQuestionAnswers,
			answerDraftEditVersion: input.answerDraftEditVersion,
		});
		return saved?.pendingAnswerDraft?.answerDraftEditVersion === input.answerDraftEditVersion;
	}
	return {
		handleItem(...args: Parameters<typeof handleItem>) {
			const [action] = args;
			return action.kind === "answer" || action.kind === "returnQuestion" || action.kind === "noOpinion"
				? withPendingQuestionWrite(action.itemId, () => handleItem(...args))
				: handleItem(...args);
		},
		saveDraft(input: CockpitDraft) {
			return input.editing ? saveDraft(input) : withPendingQuestionWrite(input.itemId, () => saveDraft(input));
		},
		async listRecentHandlingRequests() {
			await recoverHandlingRecords();
			const rows = recentReceiptEntries();
			await reconcileReplies(rows);
			return rows.map((e) => e.receipt);
		},
		async getHandlingResult(input: { itemId: string; requestId: string }) {
			await recoverHandlingRecords();
			return lookup(input.itemId, input.requestId);
		},
	};
}
