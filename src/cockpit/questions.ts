import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
	type CockpitAnnotations,
	type CockpitAnnotationsQuery,
	type CockpitDelivery,
	type CockpitDraft,
	type CockpitEvidence,
	type CockpitItem,
	type CockpitOriginal,
	type CockpitTarget,
	cockpitEvidenceSchema,
	cockpitItemSchema,
	type QuestionOwner,
	questionOwnerSchema,
	questionWithdrawalSchema,
	type RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueRequest,
	type RuntimeTaskSessionSummary,
	type TaskAskFile,
	taskAskFileSchema,
	type taskAskRequestSchema,
	type taskAskResultSchema,
} from "../core/api-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import { resolveInactivityReclaimedAgentSessionWakeEligibility, resolveSessionFacets } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "../core/task-main-session-handover-contract";
import {
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordPossiblyDelivered,
	readTaskMessageInjectionLedger,
} from "../core/task-message-injection-ledger";
import type { ResolvedKanbanActorWithEventEnvelopeContext } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { readAgentRaisedPendingUserDecisions } from "../state/agent-raised-pending-user-decision-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { getWorkspaceDirectoryPath, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { assertTaskAllowsExecution } from "../task-conversation-sessions/task-conversation-session-service";
import { readChatAnswer } from "../user-intent-records/cockpit-projection";
import { base } from "./projection";
import { identity, readCockpitEvidenceByRecordId, useDatabase, withRecordLock } from "./records";

const bodySchema = z
	.object({
		owner: questionOwnerSchema,
		file: taskAskFileSchema,
		askedAt: z.number(),
		supersededBy: z.string().optional(),
	})
	.strict();
type Body = z.infer<typeof bodySchema>;

const withdrawalSchema = z.object({
	version: z.string().uuid(),
	at: z.number(),
	agent: z.string(),
	detail: questionWithdrawalSchema,
	digest: z.string().optional(),
});
type Withdrawal = z.infer<typeof withdrawalSchema>;
type Stored = { body: string; draft: string | null; withdrawal: string | null; reopened: number | null };
function questionRows(db: Database.Database) {
	// 旧库读取不迁移，也不向旧版严格校验的题面或本人回执写入新字段。
	return db.prepare("SELECT 1 FROM sqlite_master WHERE name='question_withdrawals'").get()
		? "SELECT body,draft,withdrawal,reopened FROM questions LEFT JOIN question_withdrawals USING(item_id) WHERE 1"
		: "SELECT body,draft,NULL AS withdrawal,NULL AS reopened FROM questions WHERE 1";
}
function parseQuestion(row: Stored) {
	return {
		...bodySchema.parse(JSON.parse(row.body)),
		reopened: !!row.reopened,
		withdrawal: !row.reopened && row.withdrawal ? withdrawalSchema.parse(JSON.parse(row.withdrawal)) : undefined,
	};
}

function unavailable(): never {
	throw new TRPCError({ code: "CONFLICT", message: "提问不存在、已处理或版本已变化。" });
}
function denied(): never {
	throw new TRPCError({ code: "FORBIDDEN", message: "只能从已绑定的本机提问会话操作。" });
}
function key(owner: QuestionOwner, requestId: string) {
	return identity(owner.workspaceId, owner.taskId, owner.taskCreatedAt, owner.sessionId, requestId);
}
function canDelegate(file: TaskAskFile) {
	// 仅普通偏好可交回。即使提问方误标，也是让它在既有权限内决策，不签发任何权限。
	return (
		file.purpose === "preference" &&
		!!file.recommendation &&
		file.selectionMode === "single" &&
		!/(删除|移除|清空|销毁|抹除|覆盖|撤销|发布|上线|部署|推送|对外|外发|授权|审批|批准|权限|支付|转账|delete|remove|erase|drop|destroy|publish|release|deploy|push|approv|authoriz|permission)/iu.test(
			JSON.stringify([
				file.question,
				file.options.map((o) => [o.label, o.description]),
				file.recommendation.reason,
				file.dimensions?.map((d) => [d.name, d.options.map((o) => [o.pro, o.con])]),
			])
				.normalize("NFKC")
				.replace(/\s/gu, ""),
		)
	);
}
export function questionItem(body: Body, instanceId: string | null, now: number): CockpitItem {
	const { owner, file: q, askedAt } = body;
	const item = base("ask", instanceId, key(owner, q.requestId), q.requestId, identity(owner, q), now);
	const recommendation = q.recommendation;
	return {
		...item,
		workspaceId: owner.workspaceId,
		taskId: owner.taskId,
		taskCreatedAt: owner.taskCreatedAt,
		conversationSessionId: owner.sessionId,
		section: "pending",
		sourceStatus: "等待回答",
		waitingOn: "你",
		headline: q.question,
		question: q.question,
		askedAt,
		questionPurpose: q.purpose,
		questionId: identity(item.itemId, q.requestId),
		orderedQuestions: [
			{
				decisionQuestionId: q.requestId,
				questionMarkdown: q.question,
				headerMarkdown: null,
				options: q.options,
				selectionMode: q.selectionMode,
				allowsFreeformAnswer: true,
				dimensions: q.dimensions,
				recommendation,
			},
		],
		capabilities: ["answer", "returnQuestion", "protectEdit", ...(canDelegate(q) ? ["noOpinion"] : [])],
		evidence: [{ partId: "asked", label: "提问时间", text: new Date(askedAt).toISOString() }],
	};
}
function questionRecord(itemId: string) {
	return useDatabase<ReturnType<typeof parseQuestion> | null>(false, null, (db) => {
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='questions'").get()) return null;
		const r = db.prepare<[string], Stored>(`${questionRows(db)} AND item_id=?`).get(itemId);
		return r ? parseQuestion(r) : null;
	});
}
export function readQuestions(workspace: string, instanceId: string | null, now: number) {
	return useDatabase<{ item: CockpitItem; owner: QuestionOwner; supersededBy?: string }[]>(false, [], (db) => {
		if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='questions'").get()) return [];
		return db
			.prepare<[string], Stored>(`${questionRows(db)} AND workspace=?`)
			.all(workspace)
			.map((row) => {
				const body = parseQuestion(row);
				if (body.owner.workspaceId !== workspace) unavailable();
				const item = questionItem(body, instanceId, now);
				if (row.draft) item.draft = cockpitItemSchema.shape.draft.parse(JSON.parse(row.draft));
				if (body.reopened) {
					item.capabilities = item.capabilities.filter((c) => c !== "protectEdit");
					item.evidence.push({
						partId: "reopened",
						label: "处理记录",
						text: "提问方撤下后，你重新打开了这道题。",
					});
				}
				if (body.withdrawal) {
					const { detail, version, at } = body.withdrawal;
					item.section = "handled";
					item.waitingOn = null;
					item.handlingVersion = version;
					item.capabilities = ["resume"];
					item.sourceStatus = detail.reason === "answered_in_chat" ? "已在聊天里回答" : "提问方已撤下";
					item.handling =
						detail.reason === "answered_in_chat"
							? "提问方已撤下。这次撤下不代表你在驾驶舱做了选择，也不会生成决定或授权。"
							: `提问方说明 · ${detail.note}`;
					item.evidence.push({ partId: "withdrawal", label: "撤下时间", text: new Date(at).toISOString() });
					if (detail.reason === "answered_in_chat")
						item.evidence.push({
							partId: "chat-answer",
							label: "聊天原话",
							text: detail.utteranceId,
							originalKind: "text",
						});
				} else if (body.supersededBy) {
					item.section = "handled";
					item.sourceStatus = "已被改问取代";
					item.waitingOn = null;
					item.handling = "已被新问题取代，旧版本仅供查阅。";
					item.historical = true;
					item.draft = null;
					item.capabilities = [];
				}
				return { item, owner: body.owner, supersededBy: body.supersededBy };
			});
	});
}
export function questionOwner(item: CockpitItem) {
	const q = questionRecord(item.itemId);
	if (
		!q ||
		q.supersededBy ||
		questionItem(q, null, 0).revision !== item.revision ||
		(q.withdrawal
			? item.section !== "handled" || item.handlingVersion !== q.withdrawal.version
			: item.section === "handled")
	)
		unavailable();
	return q.owner;
}
export async function readChatOriginal(item: CockpitItem): Promise<CockpitOriginal> {
	const expired = { kind: "unavailable", reason: "expired" } as const;
	try {
		const q = questionRecord(item.itemId);
		const w = q?.withdrawal;
		if (!q || !w || w.version !== item.handlingVersion || w.detail.reason !== "answered_in_chat") return expired;
		const answer = await readChatAnswer(w.detail.utteranceId, q.owner, w.agent, q.askedAt);
		if (!answer || answer.digest !== w.digest || questionRecord(item.itemId)?.withdrawal?.version !== w.version)
			return expired;
		if (!scanOutboundWorkingAgentPromptForQuotaLeakage(answer.text).allowed)
			return { kind: "unavailable", reason: "forbidden" };
		return { kind: "text", text: answer.text };
	} catch {
		return { kind: "unavailable", reason: "unavailable" };
	}
}
// 同一运行时受理所有本机与对端浏览器请求。短暂占位不写处理库，避免文件监听引发整站刷新。
// 真正的草稿和提交仍在记录锁内落盘。到达的提交先占位，覆盖重新读取清单的时间窗。
const editingUntil = new Map<string, number>();
const writing = new Map<string, number>();
function editKey(itemId: string) {
	return identity(getRuntimeHomePath(), itemId);
}
export async function withPendingQuestionWrite<T>(itemId: string, run: () => Promise<T>) {
	const key = editKey(itemId);
	writing.set(key, (writing.get(key) ?? 0) + 1);
	try {
		return await run();
	} finally {
		const left = (writing.get(key) ?? 1) - 1;
		if (left) writing.set(key, left);
		else writing.delete(key);
	}
}
export function protectQuestionEdit(input: CockpitTarget) {
	const q = questionRecord(input.itemId);
	if (!q || q.supersededBy || q.withdrawal || q.reopened) return false;
	const item = questionItem(q, null, 0);
	if (
		input.occurrenceId !== item.occurrenceId ||
		input.revision !== item.revision ||
		input.questionId !== item.questionId
	)
		return false;
	const now = Date.now();
	const latest = useDatabase(false, undefined, (db) =>
		db
			.prepare<
				[string],
				{ kind: string; revisitAt: number | null }
			>(`SELECT kind,json_extract(evidence,'$.action.revisitAt') AS revisitAt
		FROM records WHERE item_id=? AND kind NOT IN ('comment','cancelUnreceived') ORDER BY rowid DESC LIMIT 1`)
			.get(input.itemId),
	);
	if (latest && (["answer", "returnQuestion", "noOpinion"].includes(latest.kind) || (latest.revisitAt ?? 0) > now))
		return false;
	for (const [key, until] of editingUntil) if (until <= now) editingUntil.delete(key);
	editingUntil.set(editKey(input.itemId), now + 60000);
	return true;
}
export function saveQuestionDraft(input: CockpitDraft) {
	return useDatabase(true, false, (db) => {
		// 退回标注与答卷独立递增，切换题目、失焦或迟到的保存都不能清掉另一部分。
		const note = input.returnNote !== undefined;
		const next = note
			? { returnNote: { text: input.returnNote, version: input.answerDraftEditVersion }, savedAt: Date.now() }
			: {
					answerDraftEditVersion: input.answerDraftEditVersion,
					orderedQuestionAnswers: input.orderedQuestionAnswers,
					savedAt: Date.now(),
				};
		const result = db
			.prepare(`UPDATE questions SET draft=json_patch(COALESCE(draft,'{"orderedQuestionAnswers":[]}'),?) WHERE item_id=?
 AND json_extract(body,'$.supersededBy') IS NULL
 AND NOT EXISTS (SELECT 1 FROM question_withdrawals a WHERE a.item_id=questions.item_id AND withdrawal IS NOT NULL AND reopened=0)
 AND COALESCE(json_extract(draft,?),-1) < ?
 AND NOT EXISTS (SELECT 1 FROM records WHERE item_id=? AND kind IN ('answer','returnQuestion','noOpinion'))`)
			.run(
				JSON.stringify(next),
				input.itemId,
				note ? "$.returnNote.version" : "$.answerDraftEditVersion",
				input.answerDraftEditVersion,
				input.itemId,
			);
		return result.changes === 1;
	});
}
function savedResponse(itemId: string) {
	return useDatabase<CockpitEvidence | null>(false, null, (db) => {
		const r = db
			.prepare<[string], { evidence: string }>(
				"SELECT evidence FROM records WHERE item_id=? AND kind IN ('answer','returnQuestion','noOpinion') AND committed=1 ORDER BY rowid DESC LIMIT 1",
			)
			.get(itemId);
		return r ? cockpitEvidenceSchema.parse(JSON.parse(r.evidence)) : null;
	});
}

// 提问必须来自在线原会话。回传另允许同一原生身份的干净空闲回收，由统一队列唤醒。
export function matchesQuestionOwner(
	owner: QuestionOwner,
	s: RuntimeTaskSessionSummary | undefined,
	allowReclaimed = false,
): s is RuntimeTaskSessionSummary {
	return (
		!!s &&
		s.taskId === owner.sessionId &&
		(s.taskConversationSessionMetadata?.workspaceTaskId ?? s.taskId) === owner.taskId &&
		(owner.nativeSessionId
			? s.agentNativeConversationSessionIdentity?.nativeSessionId === owner.nativeSessionId &&
				s.agentNativeConversationSessionIdentity.sourceAgentId === s.agentId
			: !!owner.incarnationId && s.runtimeSessionIncarnationId === owner.incarnationId) &&
		(resolveSessionFacets(s).liveness === "live" ||
			(allowReclaimed &&
				!!owner.nativeSessionId &&
				resolveInactivityReclaimedAgentSessionWakeEligibility(s).eligible))
	);
}
export async function verifyQuestionOwner(
	owner: QuestionOwner,
	repoPath: string,
	live?: RuntimeTaskSessionSummary,
	allowReclaimed = false,
) {
	const view = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), owner.workspaceId);
	if (!view?.board) throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "提问所属项目暂不可读。" });
	const card = assertTaskAllowsExecution(view.board, owner.taskId, owner.taskCreatedAt);
	const s = live ?? view.sessions[owner.sessionId];
	if (
		!matchesQuestionOwner(owner, s, allowReclaimed) ||
		(isTaskMainSessionHandoverSuspendingAutomaticActions(card) &&
			resolveMainTaskConversationSessionId(card) !== owner.sessionId)
	)
		denied();
	const stops = await createTaskConversationSessionOperationStore().read({
		workspaceId: owner.workspaceId,
		workspacePath: repoPath,
	});
	if (
		stops.explicitlyStoppedSessionIds.includes(owner.taskId) ||
		stops.explicitlyStoppedSessionIds.includes(owner.sessionId)
	)
		denied();
	return s;
}

function checkWithdrawalReason(file: TaskAskFile, detail: Withdrawal["detail"]) {
	if (file.purpose === "authorization" && detail.reason !== "answered_in_chat")
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "许可题只能凭本人聊天原话撤下，请使用 answered_in_chat 并附原话编号，不能按 obsolete 撤下。",
		});
}

function withdrawQuestion(itemId: string, withdrawal: Withdrawal) {
	// 与保存草稿、答题、重开共用记录锁。未确认的提交也占位，不能因投递尚未完成而覆盖。
	if (writing.has(editKey(itemId)) || (editingUntil.get(editKey(itemId)) ?? 0) > Date.now())
		throw new TRPCError({ code: "CONFLICT", message: "用户正在填写、已有草稿或已处理，不能撤下。" });
	useDatabase(true, undefined, (db) => {
		const result = db
			.prepare(`INSERT INTO question_withdrawals(item_id, withdrawal)
			SELECT item_id, ? FROM questions WHERE item_id=? AND (draft IS NULL OR
				(json_array_length(draft,'$.orderedQuestionAnswers')=0 AND json_extract(draft,'$.returnNote.text')=''))
			AND json_extract(body,'$.supersededBy') IS NULL
			AND NOT EXISTS (SELECT 1 FROM records WHERE item_id=? AND kind IN ('answer','returnQuestion','noOpinion'))
			ON CONFLICT(item_id) DO NOTHING`)
			.run(JSON.stringify(withdrawal), itemId, itemId);
		if (!result.changes)
			throw new TRPCError({ code: "CONFLICT", message: "用户正在填写、已有草稿或已处理，不能撤下。" });
	});
}

export async function taskQuestion(
	scope: { workspaceId: string; workspacePath: string },
	resolved: ResolvedKanbanActorWithEventEnvelopeContext,
	input: z.infer<typeof taskAskRequestSchema>,
	live?: RuntimeTaskSessionSummary | null,
): Promise<z.infer<typeof taskAskResultSchema>> {
	if (live === null) denied();
	const actor = resolved.resolvedKanbanActor;
	const native = resolved.actorNativeConversationSessionIdentity;
	const sessionId = resolved.actorKanbanTaskConversationSessionId;
	if (actor.kanbanActorKind !== "kanban_board_card_work_unit" || !sessionId) denied();
	if (!native)
		throw new TRPCError({
			code: "FORBIDDEN",
			message: "缺少原生会话身份，无法登记或查询，请用原生提问并在题面列出利弊。",
		});
	const { workspaceId, taskId, taskIncarnationCreatedAtEpochMs: taskCreatedAt } = actor.actingKanbanBoardCardWorkUnit;
	if (workspaceId !== scope.workspaceId) denied();
	const owner: QuestionOwner = {
		workspaceId,
		taskId,
		taskCreatedAt,
		sessionId,
		nativeSessionId: native.nativeConversationSessionId,
		incarnationId: null,
	};
	const s = await verifyQuestionOwner(owner, scope.workspacePath, live);
	if (s.agentId !== native.conversationSessionHostKanbanAgentId) denied();
	const file = "ask" in input ? input.ask : null;
	const requestId = "result" in input ? input.result : "withdraw" in input ? input.withdraw : input.ask.requestId;
	const itemId = identity("ask", key(owner, requestId));
	if (file && !scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(file)).allowed)
		throw new TRPCError({ code: "BAD_REQUEST", message: "题面包含不能提交的内容。" });
	let withdrawal: Withdrawal | undefined;
	if ("withdraw" in input) {
		const q = questionRecord(itemId);
		if (!q || q.supersededBy || !isDeepStrictEqual(owner, q.owner)) unavailable();
		if (q.reopened) throw new TRPCError({ code: "CONFLICT", message: "用户已重新打开，不能再次撤下。" });
		const detail = input.withdrawal;
		checkWithdrawalReason(q.file, detail);
		if (!scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(detail)).allowed)
			throw new TRPCError({ code: "BAD_REQUEST", message: "撤下原因包含不能提交的内容。" });
		withdrawal = { version: randomUUID(), at: Date.now(), agent: s.agentId, detail };
		if (
			q.withdrawal &&
			(isDeepStrictEqual(q.withdrawal.detail, detail) ||
				(detail.reason === "answered_in_chat" &&
					q.withdrawal.detail.reason === "answered_in_chat" &&
					q.withdrawal.detail.utteranceId === `${s.agentId}:${owner.nativeSessionId}#${detail.utteranceId}`))
		)
			withdrawal = q.withdrawal;
		else if (detail.reason === "answered_in_chat") {
			// 避免全量索引读取阻塞正在提交或保存的本人操作。提交前持锁复查原题。
			const answer = await readChatAnswer(detail.utteranceId, owner, s.agentId, q.askedAt).catch(() => null);
			if (!answer || !scanOutboundWorkingAgentPromptForQuotaLeakage(answer.text).allowed)
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "无法核验提问后同一会话的本人聊天原话。仅支持可显示、有本人输入依据的聊天消息。",
				});
			withdrawal.detail = { ...detail, utteranceId: answer.utteranceId };
			withdrawal.digest = answer.digest;
		}
	}
	return withRecordLock(async () => {
		const previous = questionRecord(itemId);
		if (previous && (!isDeepStrictEqual(owner, previous.owner) || (file && !isDeepStrictEqual(file, previous.file))))
			unavailable();
		if (!previous && !file) unavailable();
		const body = previous ?? bodySchema.parse({ owner, file, askedAt: Date.now() });
		if (withdrawal) {
			if (!previous || previous.reopened || previous.supersededBy) unavailable();
			checkWithdrawalReason(previous.file, withdrawal.detail);
			if (previous.withdrawal) {
				if (!isDeepStrictEqual(previous.withdrawal.detail, withdrawal.detail)) unavailable();
			} else withdrawQuestion(itemId, withdrawal);
		}
		if (!previous) {
			const replacedId = file?.supersedes ? identity("ask", key(owner, file.supersedes)) : null;
			const old = replacedId && questionRecord(replacedId);
			if (replacedId && (!old || !isDeepStrictEqual(old.owner, owner) || old.supersededBy || old.withdrawal))
				unavailable();
			const prior = replacedId ? savedResponse(replacedId) : null;
			if (prior && prior.action.kind !== "returnQuestion") unavailable();
			useDatabase(true, undefined, (db) => {
				db.transaction(() => {
					if (replacedId && old)
						db.prepare("UPDATE questions SET body=? WHERE item_id=?").run(
							JSON.stringify({ owner: old.owner, file: old.file, askedAt: old.askedAt, supersededBy: itemId }),
							replacedId,
						);
					db.prepare("INSERT INTO questions(item_id,workspace,body) VALUES(?,?,?)").run(
						itemId,
						workspaceId,
						JSON.stringify(body),
					);
				})();
			});
		}
		const item = questionItem(body, null, 0);
		const evidence = savedResponse(itemId);
		const kind = evidence?.action.kind;
		const detail = (previous?.withdrawal ?? withdrawal)?.detail;
		return {
			requestId,
			itemId,
			revision: item.revision,
			href: item.href,
			...(detail ? { withdrawal: detail } : {}),
			outcome:
				kind === "answer" || kind === "returnQuestion" || kind === "noOpinion"
					? kind
					: body.supersededBy
						? "superseded"
						: detail
							? "withdrawn"
							: "pending",
			response: evidence ? replyText(evidence, item) : null,
		};
	});
}
export function replyText(e: CockpitEvidence, item: CockpitItem) {
	const a = e.action,
		q = item.orderedQuestions[0];
	const lines = [e.question ?? item.headline];
	if (a.kind === "returnQuestion") {
		lines.push("用户标注并退回了问题，未作答、未授权。请改问、补材料，或在已有权限内自行决定。", `标注：${a.text}`);
	} else if (a.kind === "noOpinion") {
		lines.push(
			"用户没有意见，把选择交还给你。这不构成用户决定或授权。请仅在已有权限内按你的推荐处理，说明选择与理由。需要本人许可的操作仍须单独请示。",
		);
		const r = q?.recommendation;
		if (r) lines.push(`提问时推荐：${q.options.find((o) => o.optionId === r.optionId)?.label}。${r.reason}`);
	} else if (a.kind === "answer") {
		for (const row of e.answers) {
			if (row.labels.length) lines.push(`选择：${row.labels.join("、")}`);
			if (row.text) lines.push(`本人回答：${row.text}`);
		}
	}
	const answer = a.kind === "answer" ? a.orderedQuestionAnswers[0] : null;
	const comments = answer?.optionComments ?? (a.kind === "noOpinion" ? a.optionComments : undefined);
	for (const c of comments ?? []) {
		if (c.text.trim())
			lines.push(
				"选项评论（" +
					(answer?.selectedOptionIds.includes(c.optionId) ? "已选" : "未选") +
					"，" +
					q?.options.find((o) => o.optionId === c.optionId)?.label +
					"）：" +
					c.text,
			);
	}
	return lines.join("\n");
}

export type ReplyEnqueue = (
	owner: QuestionOwner,
	message: RuntimeAgentIdleGatedProgrammaticTaskChatMessageEnqueueRequest & { expectedTaskCreatedAt: number },
	nativeReturnRecordId: string | null,
) => Promise<boolean>;
const deliveryKey = (e: Pick<CockpitEvidence, "receipt">) => `question-reply-${e.receipt.recordId}`;
// 队列可能等待到原生对话已经更换，不能只看任务号或当前进程。
export function queuedReplyOwner(workspaceId: string, sessionId: string, taskId: string, key: string) {
	const prefix = "question-reply-";
	if (!key.startsWith(prefix)) return null;
	const e = readCockpitEvidenceByRecordId(key.slice(prefix.length));
	const o = e?.returnTo;
	return e &&
		o &&
		deliveryKey(e) === key &&
		o.workspaceId === workspaceId &&
		o.taskId === taskId &&
		o.sessionId === sessionId
		? o
		: null;
}

// 标注永远不构造原生答案。只允许退出同一代、同一题、能读屏确认的选择器。
export async function prepareNativeReturn(
	owner: QuestionOwner,
	recordId: string,
	live: () => RuntimeTaskSessionSummary | undefined,
	dismiss: () => Promise<boolean>,
) {
	const records = await readAgentRaisedPendingUserDecisions(owner.workspaceId, { requireCompleteRead: true });
	const current = records.find((r) => r.cockpitAnswer?.receipt.recordId === recordId);
	if (
		!current ||
		current.status !== "dismissed" ||
		current.cockpitAnswer?.action.kind !== "returnQuestion" ||
		current.decisionKind !== "ordinary_user_question" ||
		current.taskId !== owner.sessionId ||
		current.binding?.workspaceTaskId !== owner.taskId ||
		current.binding.taskCreatedAt !== owner.taskCreatedAt ||
		records.some(
			(r) =>
				r.taskId === owner.sessionId &&
				r.decisionId !== current.decisionId &&
				(r.status === "pending" || r.askedAt >= current.askedAt),
		)
	)
		return false;
	const s = live();
	if (!matchesQuestionOwner(owner, s, true) || s.agentId !== current.agentId) return false;
	const facets = resolveSessionFacets(s);
	if (facets.userTurnKind !== "question") return true;
	if (
		s.agentId !== "claude" ||
		facets.turnOwner !== "user" ||
		!owner.incarnationId ||
		owner.incarnationId !== s.runtimeSessionIncarnationId ||
		current.originRuntimeSessionIncarnationId !== owner.incarnationId
	)
		return false;
	if (!(await dismiss())) return false;
	// 读屏确认输入框后，原生 hook 可能尚未更新回合。交给队列继续等空闲，不推断回合已结束。
	const after = live();
	return matchesQuestionOwner(owner, after) && after.runtimeSessionIncarnationId === owner.incarnationId;
}
export async function enqueueReply(
	e: CockpitEvidence,
	item: CockpitItem,
	enqueue?: ReplyEnqueue,
): Promise<CockpitDelivery> {
	const owner = e.returnTo;
	if (!owner || !enqueue) return "not_delivered";
	const text = replyText(e, item);
	if (!scanOutboundWorkingAgentPromptForQuotaLeakage(text).allowed) return "not_delivered";
	try {
		const queued = await enqueue(
			owner,
			{
				taskId: owner.taskId,
				attemptId: owner.sessionId,
				expectedTaskCreatedAt: owner.taskCreatedAt,
				source: "question-reply",
				text,
				promptSha256: createHash("sha256").update(text).digest("hex"),
				idempotencyKey: deliveryKey(e),
				maxWaitForAgentIdleMs: 24 * 60 * 60 * 1000,
			},
			item.source === "native" ? e.receipt.recordId : null,
		);
		return queued ? "pending" : "not_delivered";
	} catch {
		return "unknown";
	}
}

export async function reconcileReplies(records: Pick<CockpitEvidence, "returnTo" | "receipt">[]) {
	const byProject = new Map<string, Promise<Awaited<ReturnType<typeof readTaskMessageInjectionLedger>>>>();
	for (const e of records) {
		const o = e.returnTo;
		if (!o || !["pending", "unknown"].includes(e.receipt.deliveryOutcome)) continue;
		let rows = byProject.get(o.workspaceId);
		if (!rows) {
			rows = readTaskMessageInjectionLedger(
				getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(o.workspaceId)),
			).catch(() => []);
			byProject.set(o.workspaceId, rows);
		}
		const r = findTaskMessageInjectionRecord(await rows, o.taskId, deliveryKey(e));
		if (!r || r.attempt_id !== o.sessionId) continue;
		if (
			r.terminal_delivery_status === "delivered_and_submit_confirmed" ||
			r.terminal_delivery_status === "delivered_queued_behind_active_agent_turn"
		)
			e.receipt.deliveryOutcome = "delivered";
		else if (r.terminal_delivery_status === "delivery_failed")
			e.receipt.deliveryOutcome = isTaskMessageInjectionRecordPossiblyDelivered(r) ? "unknown" : "not_delivered";
		else e.receipt.deliveryOutcome = "pending";
	}
}

export async function listAnnotations(input: CockpitAnnotationsQuery): Promise<CockpitAnnotations> {
	const limit = input.limit ?? 20;
	const rows = useDatabase<{ n: number; evidence: string }[]>(false, [], (db) =>
		db
			.prepare<
				[number, string | null, string | null, string | null, string | null, number],
				{ n: number; evidence: string }
			>(`SELECT rowid AS n,evidence FROM records WHERE committed=1 AND kind='returnQuestion' AND rowid<?
 AND (? IS NULL OR json_extract(evidence,'$.returnTo.workspaceId')=?)
 AND (? IS NULL OR json_extract(evidence,'$.returnTo.sessionId')=?)
 ORDER BY rowid DESC LIMIT ?`)
			.all(
				input.before ?? Number.MAX_SAFE_INTEGER,
				input.workspaceId ?? null,
				input.workspaceId ?? null,
				input.sessionId ?? null,
				input.sessionId ?? null,
				limit + 1,
			),
	);
	const records = rows.slice(0, limit).map((r) => cockpitEvidenceSchema.parse(JSON.parse(r.evidence)));
	await reconcileReplies(records);
	const entries = records.map((e) => {
		if (e.action.kind !== "returnQuestion" || !e.returnTo) unavailable();
		const { itemId, recordId, revision, recordedAt, deliveryOutcome } = e.receipt;
		const { workspaceId, taskId, sessionId } = e.returnTo;
		return {
			itemId,
			recordId,
			revision,
			recordedAt,
			deliveryOutcome,
			workspaceId,
			taskId,
			sessionId,
			question: e.question?.trim() || "待核对的提问",
			text: e.action.text,
		};
	});
	return { entries, next: rows.length > limit ? (rows[limit - 1]?.n ?? null) : null };
}
