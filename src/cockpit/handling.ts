import { randomUUID } from "node:crypto";
import {
	getRequest,
	lastExclusiveRequest,
	pendingAnswerWrites,
	recentReceipts,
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
	RuntimeAnswerAgentRaisedPendingUserDecisionRequest,
} from "../core/api-contract";

import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";

import {
	readAgentRaisedPendingUserDecisions,
	saveAgentRaisedPendingUserDecisionAnswerDraft,
} from "../state/agent-raised-pending-user-decision-store";

import { identity, nativeItem } from "./projection";

export type AnswerNative = (
	workspaceId: string,
	body: RuntimeAnswerAgentRaisedPendingUserDecisionRequest,
	evidence: CockpitEvidence,
) => Promise<{ ok: boolean }>;
function conflict(): never {
	throw new TRPCError({ code: "CONFLICT", message: "事项已变化或操作不可用，请重新核对。" });
}

export function applyHandling(item: CockpitItem, records: readonly CockpitEvidence[], now: number) {
	const relevant = records.filter(
		(r) =>
			r.receipt.itemId === item.itemId &&
			(r.action.kind === "comment" || r.receipt.occurrenceId === item.occurrenceId),
	);
	for (const { action, receipt } of relevant) {
		if (action.kind === "comment") {
			item.comments.push({
				recordId: receipt.recordId,
				partId: action.partId ?? null,
				parentId: action.parentId ?? null,
				text: action.text,
				recordedAt: receipt.recordedAt,
				revision: receipt.revision,
			});
		} else if (receipt.revision === item.revision && item.section !== "handled") {
			item.handlingVersion = receipt.handlingVersion;
			item.revisitAt = "revisitAt" in action ? action.revisitAt : null;
		}
	}
	if (item.section !== "pending") item.revisitAt = null;
	if (item.revisitAt !== null && item.revisitAt <= now) {
		item.handlingVersion = identity("due", item.handlingVersion);
		item.revisitAt = null;
	}
	if (item.section === "pending" && item.revisitAt !== null) {
		item.section = "held";
		item.capabilities = item.capabilities.filter((c) => c !== "answer" && c !== "hold");
		item.capabilities.push("resume", "reschedule");
	}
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
	return decision.answer?.answerSource === "agent_terminal"
		? { ...original, result: "superseded", deliveryOutcome: "unknown" }
		: { ...original, deliveryOutcome: nativeItem(decision, null, 0).deliveryOutcome };
}

export function refreshArchivedReceipt(decision: NonNullable<Awaited<ReturnType<typeof findNative>>>) {
	if (!decision.cockpitAnswer) return;
	const receipt = nativeReceipt(decision);
	const record = getRequest(receipt.requestId);
	if (record && !isDeepStrictEqual(record.evidence.receipt, receipt)) updateReceipt(receipt);
}
export function createHandling(load: () => Promise<{ items: CockpitItem[] }>, answerNative?: AnswerNative) {
	async function current(id: string) {
		const item = (await load()).items.find((i) => i.itemId === id);
		if (!item) conflict();
		return item;
	}
	async function lookup(itemId: string, requestId: string): Promise<CockpitReceipt | null> {
		const record = getRequest(requestId);
		if (!record || record.evidence.receipt.itemId !== itemId) return null;
		const { receipt } = record.evidence;
		if (!record.workspace) return receipt;
		const decisions = await readAgentRaisedPendingUserDecisions(record.workspace, {
			requireCompleteRead: true,
		}).catch(() => null);
		const decision = decisions?.find((r) => r.cockpitAnswer?.receipt.requestId === requestId);
		if (!decision) return record.committed ? receipt : null;
		return nativeReceipt(decision);
	}
	async function handleItem(action: CockpitAction, sessionId: string): Promise<CockpitReceipt> {
		// 先按本人请求号查询，不依赖该事项仍出现在清单。锁只覆盖本机检查和提交，绝不覆盖恢复或投递。
		await recoverHandlingRecords();
		const before = lastExclusiveRequest(action.itemId);
		const candidate = getRequest(action.requestId) ? null : await current(action.itemId);

		const prepare = async () => {
			const previous = getRequest(action.requestId);
			if (previous) {
				if (previous.evidence.receipt.itemId !== action.itemId) conflict();
				if (action.kind !== "cancelUnreceived" && !isDeepStrictEqual(previous.evidence.action, action)) conflict();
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
			if (action.kind !== "comment" && lastExclusiveRequest(action.itemId) !== before) conflict();
			if (
				!item.capabilities.includes(action.kind) ||
				action.occurrenceId !== item.occurrenceId ||
				action.expectedRevision !== item.revision ||
				(action.questionId ?? null) !== item.questionId ||
				(action.kind !== "comment" && action.expectedHandlingVersion !== item.handlingVersion)
			)
				conflict();
			const recordedAt = Date.now();
			if ("revisitAt" in action) {
				if (action.revisitAt <= recordedAt || action.revisitAt > 8640000000000000) conflict();
				try {
					new Intl.DateTimeFormat("zh-CN", { timeZone: action.timeZone });
				} catch {
					conflict();
				}
			}
			if (action.kind === "comment") {
				if (
					!action.text.trim() ||
					(action.partId && !item.evidence.some((e) => e.partId === action.partId)) ||
					(action.parentId &&
						!item.comments.some((c) => c.recordId === action.parentId && c.partId === (action.partId ?? null)))
				)
					conflict();
			}
			if (!scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(action)).allowed)
				throw new TRPCError({ code: "BAD_REQUEST", message: "内容包含不能在这里保存的信息。" });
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
				deliveryOutcome: action.kind === "answer" ? "pending" : "not_applicable",
			};
			const evidence: CockpitEvidence = {
				receipt,
				action,
				actor: { sessionId, instanceId: item.sourceRef.instanceId, kind: "browser" },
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
					await answerNative(
						native.workspaceId,
						{
							decisionId: native.decisionId,
							selectedOptionIds: first.selectedOptionIds,
							freeformText: first.freeformText,
							orderedQuestionAnswers: action.orderedQuestionAnswers,
						},
						evidence,
					);
					const accepted = await lookup(item.itemId, action.requestId);
					if (!accepted && getRequest(action.requestId))
						throw new TRPCError({ code: "TIMEOUT", message: "提交结果尚待核对" });
					if (accepted?.result === "cancelled") return accepted;
					const stored = getRequest(action.requestId);
					if (stored && !isDeepStrictEqual(stored.evidence.action, action)) conflict();
					return accepted ?? conflict();
				};
			}
			storeEvidence(evidence);
			return receipt;
		};
		const result = await withRecordLock(prepare);
		return typeof result === "function" ? result() : result;
	}
	async function saveDraft(input: CockpitDraft) {
		const item = await current(input.itemId);
		if (
			!item.capabilities.includes("answer") ||
			input.revision !== item.revision ||
			input.occurrenceId !== item.occurrenceId ||
			input.questionId !== item.questionId
		)
			conflict();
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
		handleItem,
		saveDraft,
		async listRecentHandlingRequests() {
			await recoverHandlingRecords();
			return recentReceipts();
		},
		async getHandlingResult(input: { itemId: string; requestId: string }) {
			await recoverHandlingRecords();
			return lookup(input.itemId, input.requestId);
		},
	};
}
