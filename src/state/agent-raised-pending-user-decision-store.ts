// 「agent 发起、正等用户拍板」的决策账本：每个 workspace 一个
// agent-raised-pending-user-decisions.json（与 board.json / notifications.json 同级）。
//
// 存在意义：会话在宽限期到期后会被回收，进程一死，那个「agent 刚问了你一个问题」的 TUI 画面
// 就没了。本账本让问题正文与结构化选项**独立于会话进程存活**，用户下次进入任务时由 UI 主动
// 重现，回答后再幂等送回恢复出来的 agent。落库发生在 agent 提问的**那一刻**（不是等到期才落），
// 故 crash / kill -9 / 断电同样不丢。
//
// 刻意的类型层面约束：decisionKind 只有「普通提问」与「工具授权请求」两种，**没有 plan_review**。
// 计划审批不做 carry-forward（用户拍板），把它排除在枚举之外即从类型上杜绝「计划审批冒充普通
// 提问被重现」——这是本仓 userTurnKind 采集里刻意区分 plan_review / question 的同一条不变量。
//
// 骨架（串行写队列 / 原子写 / 损坏容错 / 上限裁剪 / 路径遍历守卫）对齐 notification-log-store.ts。
//
// 隐私：问题正文与选项**只**写入本文件（与 board/sessions 同目录同权限），绝不进普通诊断日志、
// [user-turn-kind] 日志或 latestHookActivity。tool_permission_request 只存工具名与参数**摘要**，
// 不存参数正文，避免把命令行 / 路径 / 密钥落进盘。
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import {
	archivedAnswers,
	confirmAnswer,
	getRequest,
	identity,
	readHandlingRecords,
	storeEvidence,
	withRecordLock,
} from "../cockpit/records";
import { splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText } from "../core/agent-terminal-multi-select-answer-text-parsing";
import {
	injectionLedgerTerminalDeliveryReceiptSchema,
	type RuntimeAgentRaisedDecisionQuestion,
	type RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
	type RuntimeSaveAgentRaisedPendingUserDecisionAnswerDraftRequest,
	runtimeAgentConversationPromptSubmissionAcceptanceSchema,
	runtimeAgentIdSchema,
	runtimeAgentRaisedDecisionQuestionSchema,
	runtimeAgentRaisedPendingUserDecisionAnswerDraftSchema,
	runtimeAgentSessionTransportSchema,
} from "../core/api-contract";
import { type CockpitEvidence, cockpitEvidenceSchema, optionCommentsSchema } from "../core/cockpit-contract";
import {
	assertNotHomeAgentSession,
	HOME_AGENT_RETIRED_EXECUTION_ERROR,
	isHomeAgentSessionId,
} from "../core/home-agent-session";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { lockedFileSystem } from "../fs/locked-file-system";
import { assertWorkspaceBackgroundStateWritesAreAllowed } from "./duplicate-project-consolidation-status";
import { getRuntimeHomePath } from "./runtime-home-path";
import {
	describeUnreadablePersistedJsonFailure,
	preserveUnreadablePersistedJsonFileBeforeFailOpenFallback,
} from "./unreadable-persisted-json-file-preservation";
import {
	getWorkspaceDirectoryPath,
	getWorkspacesRootPath,
	listWorkspaceIndexEntries,
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
} from "./workspace-state";

const AGENT_RAISED_PENDING_USER_DECISION_FILENAME = "agent-raised-pending-user-decisions.json";

// 每 workspace 上限。已回答 / 已放弃的记录留作审计与「答案是否已送达」追踪，超限丢最旧。
const MAX_RECORDS_PER_WORKSPACE = 200;

export const AGENT_RAISED_PENDING_USER_DECISION_SCHEMA_VERSION = 4;

// ⚠️ 有意不包含 plan_review：计划审批不做 durable carry-forward。新增取值前请回读本文件头部注释。
export const agentRaisedPendingUserDecisionKindSchema = z.enum([
	// agent 在问一个需要你回答的普通问题（Claude AskUserQuestion / Cline ask_followup_question / …）。
	"ordinary_user_question",
	// agent 在请求一次工具授权（Claude PermissionRequest / ACP session/request_permission / …）。
	"tool_permission_request",
]);
export type AgentRaisedPendingUserDecisionKind = z.infer<typeof agentRaisedPendingUserDecisionKindSchema>;

export const agentRaisedPendingUserDecisionStatusSchema = z.enum([
	// 等用户拍板（会话是否还活着都不影响本状态）。
	"pending",
	// 用户已给出答案（是否已送达 agent 见 answerDeliveryState）。
	"answered",
	// 用户显式放弃回答（终态）。
	"dismissed",
	// 同一 task 上出现了更新的同类决策，本条作废（终态）。
	"superseded",
]);
export type AgentRaisedPendingUserDecisionStatus = z.infer<typeof agentRaisedPendingUserDecisionStatusSchema>;

export const agentRaisedPendingUserDecisionAnswerDeliveryStateSchema = z.enum([
	"not_answered",
	// 答案已原子落盘、期限已作废，但尚未投递（会话可能还没恢复起来）。
	"answer_recorded",
	"delivery_in_progress",
	"delivery_unconfirmed",
	"delivered",
	"delivery_failed",
]);
export type AgentRaisedPendingUserDecisionAnswerDeliveryState = z.infer<
	typeof agentRaisedPendingUserDecisionAnswerDeliveryStateSchema
>;

const agentRaisedPendingUserDecisionOptionSchema = z.object({
	optionId: z.string(),
	label: z.string(),
	description: z.string().optional(),
	previewText: z.string().optional(),
});
export type AgentRaisedPendingUserDecisionOption = z.infer<typeof agentRaisedPendingUserDecisionOptionSchema>;

const agentRaisedPendingUserDecisionAnswerSchema = z.object({
	selectedOptionIds: z.array(z.string()),
	freeformText: z.string().nullable(),
	orderedQuestionAnswers: z
		.array(
			z.object({
				decisionQuestionId: z.string(),
				optionComments: optionCommentsSchema.optional(),
				selectedOptionIds: z.array(z.string()),
				freeformText: z.string().nullable(),
			}),
		)
		.optional(),
	answeredAt: z.number(),
	// 答案从哪来。旧记录没有该字段，一律是 Kanban 面板作答（本字段加入前只有这一个入口）。
	answerSource: z.enum(["kanban_panel", "agent_terminal"]).optional(),
	// 终端作答时 harness 回传的逐问原文（含备注）。它是问答记录的真相源：标签可能对不上结构化选项
	// （「Other」手打的文字），备注也没有别的地方能放。
	agentTerminalAnswersForQuestions: z
		.array(
			z.object({
				questionText: z.string(),
				answerText: z.string().nullable(),
				notesText: z.string().nullable(),
			}),
		)
		.optional(),
});
export type AgentRaisedPendingUserDecisionAnswer = z.infer<typeof agentRaisedPendingUserDecisionAnswerSchema>;

const agentRaisedPendingUserDecisionAnswerDeliveryAttemptSchema = z.object({
	attemptId: z.string(),
	dispatchIdempotencyKey: z.string(),
	answerMessageFormatVersion: z.literal(2).optional(),
	ownerRuntimeProcessInstanceId: z.string(),
	startedAt: z.number(),
	submissionPhase: z.enum(["preparing_session", "submission_may_have_started", "settled"]),
	submissionMayHaveStarted: z.boolean().optional(),
	state: z.enum(["delivery_in_progress", "delivery_unconfirmed", "delivery_failed", "delivered"]),
	targetNativeSessionId: z.string().nullable().optional(),
	targetRuntimeSessionIncarnationId: z.string().nullable().optional(),
	workingDirectoryPath: z.string().optional(),
	transcriptPath: z.string().nullable().optional(),
	promptSha256: z.string(),
	preSubmissionAcceptance: runtimeAgentConversationPromptSubmissionAcceptanceSchema.nullable().optional(),
	preSubmissionTranscriptByteOffset: z.number().int().nonnegative().optional(),
	preSubmissionTranscriptFileIdentity: z.string().optional(),
	acceptanceVerification: runtimeAgentConversationPromptSubmissionAcceptanceSchema.shape.verification,
	originalReceipt: injectionLedgerTerminalDeliveryReceiptSchema.optional(),
	lastReconciliationAt: z.number().optional(),
	nextReconciliationAt: z.number().nullable().optional(),
	unchangedReconciliationCount: z.number().int().nonnegative().optional(),
	evidenceFingerprint: z.string().optional(),
	reconciliationReason: z.string().optional(),
});
export type AgentRaisedPendingUserDecisionAnswerDeliveryAttempt = z.infer<
	typeof agentRaisedPendingUserDecisionAnswerDeliveryAttemptSchema
>;

const persistedAgentRaisedPendingUserDecisionSchema = z.object({
	binding: z
		.object({ workspaceTaskId: z.string(), taskCreatedAt: z.number(), conversationSessionId: z.string() })
		.optional(),
	// 答复和本人操作证据一次落盘。终端随后确答只更正当前答案，保留原提交。
	cockpitAnswer: cockpitEvidenceSchema.optional(),
	nativeConversationSessionId: z.string().optional(),
	nativeToolCallOutcome: z.enum(["interrupted_without_answer", "failed_without_answer"]).optional(),
	// 稳定去重键。由采集侧用 harness 提供的稳定标识构造（Claude 的 tool_use_id / ACP 的 decisionId /
	// Cline 的 toolCallId），故同一次提问被重复观测到时不会落成两条。
	decisionId: z.string(),
	taskId: z.string(),
	workspaceId: z.string(),
	agentId: runtimeAgentIdSchema.nullable(),
	sessionTransport: runtimeAgentSessionTransportSchema,
	decisionKind: agentRaisedPendingUserDecisionKindSchema,
	// 问题正文（markdown）。tool_permission_request 时是「agent 请求使用 X 工具」的可读描述。
	questionMarkdown: z.string(),
	options: z.array(agentRaisedPendingUserDecisionOptionSchema),
	allowsFreeformAnswer: z.boolean(),
	orderedQuestions: z.array(runtimeAgentRaisedDecisionQuestionSchema).optional(),
	askedAt: z.number(),
	// 提问当时该会话的回收期限（epoch ms，null = 无期限）。仅用于 UI 说明「这个问题等了多久才被回收」。
	graceDeadlineAt: z.number().nullable(),
	// 会话因到期被回收的时刻；未被回收则为 null（问题仍可直接答给活着的会话）。
	reclaimedAt: z.number().nullable(),
	// 提问时所属活体与回合序号。答案回投时用来判断「是否需要先恢复会话」。
	originRuntimeSessionIncarnationId: z.string().nullable(),
	originTurnSequence: z.number().int().nonnegative(),
	// 采集来源的自解释标签："claude:AskUserQuestion" / "acp:session/request_permission" / …
	// 仅存信号名，不存 payload 正文。
	sourceHarnessSignal: z.string(),
	status: agentRaisedPendingUserDecisionStatusSchema,
	// status=dismissed 时由谁放弃。旧记录没有该字段，一律是 Kanban 面板上点的「取消问题」。
	dismissalSource: z.enum(["kanban_panel", "agent_terminal", "agent_session_transport_switch"]).optional(),
	supersededByDecisionId: z.string().nullable(),
	answer: agentRaisedPendingUserDecisionAnswerSchema.nullable(),
	pendingAnswerDraft: runtimeAgentRaisedPendingUserDecisionAnswerDraftSchema.nullable().optional(),
	answerDeliveryState: agentRaisedPendingUserDecisionAnswerDeliveryStateSchema,
	// 幂等键：语义与 task-message-injections.json 一致——同一条答案无论重试多少次，只会真正
	// 送进 agent 一次。
	answerDeliveryIdempotencyKey: z.string(),
	answerDeliveryAttempts: z.array(agentRaisedPendingUserDecisionAnswerDeliveryAttemptSchema).optional(),
	answerDeliveryReconciliation: agentRaisedPendingUserDecisionAnswerDeliveryAttemptSchema
		.pick({
			lastReconciliationAt: true,
			nextReconciliationAt: true,
			unchangedReconciliationCount: true,
			evidenceFingerprint: true,
			reconciliationReason: true,
		})
		.optional(),
	answerHandledConfirmation: z
		.object({
			confirmedAt: z.number(),
			source: z.literal("kanban_panel_terminal_confirmation"),
		})
		.optional(),
	lastAnswerDeliveryFailureReason: z.string().nullable(),
	createdAt: z.number(),
	updatedAt: z.number(),
	payloadSchemaVersion: z.number().int().nonnegative(),
});
export type PersistedAgentRaisedPendingUserDecision = z.infer<typeof persistedAgentRaisedPendingUserDecisionSchema>;

const persistedAgentRaisedPendingUserDecisionFileSchema = z.array(persistedAgentRaisedPendingUserDecisionSchema);

export interface RecordAgentRaisedPendingUserDecisionInput {
	workspaceTaskId?: string;
	nativeConversationSessionId?: string;
	decisionId: string;
	taskId: string;
	workspaceId: string;
	agentId: z.infer<typeof runtimeAgentIdSchema> | null;
	sessionTransport: z.infer<typeof runtimeAgentSessionTransportSchema>;
	decisionKind: AgentRaisedPendingUserDecisionKind;
	questionMarkdown: string;
	options: AgentRaisedPendingUserDecisionOption[];
	allowsFreeformAnswer: boolean;
	orderedQuestions?: RuntimeAgentRaisedDecisionQuestion[];
	askedAt: number;
	graceDeadlineAt: number | null;
	originRuntimeSessionIncarnationId: string | null;
	originTurnSequence: number;
	sourceHarnessSignal: string;
}

export function resolveAgentRaisedPendingUserDecisionOrderedQuestions(
	record: Pick<
		PersistedAgentRaisedPendingUserDecision,
		"allowsFreeformAnswer" | "options" | "orderedQuestions" | "questionMarkdown"
	>,
): RuntimeAgentRaisedDecisionQuestion[] {
	if (record.orderedQuestions && record.orderedQuestions.length > 0) {
		return record.orderedQuestions;
	}
	return [
		{
			decisionQuestionId: "question-0",
			headerMarkdown: null,
			questionMarkdown: record.questionMarkdown,
			selectionMode: "single",
			options: record.options,
			allowsFreeformAnswer: record.allowsFreeformAnswer,
		},
	];
}

export function buildAgentRaisedPendingUserDecisionAnswerDeliveryIdempotencyKey(decisionId: string): string {
	return `agent-raised-pending-user-decision-answer:${decisionId}`;
}

// 历史记录可能缺少 binding，已有绑定时同时检查宿主和会话。
export function isHomeAgentUserDecision(record: PersistedAgentRaisedPendingUserDecision | null | undefined): boolean {
	return (
		isHomeAgentSessionId(record?.taskId) ||
		isHomeAgentSessionId(record?.binding?.workspaceTaskId) ||
		isHomeAgentSessionId(record?.binding?.conversationSessionId)
	);
}

// 「仍需 UI 呈现或仍需投递」的记录：等人拍板的，以及已答但尚未确认送达的。
// 接受 null / undefined（各写入函数在记录不存在 / 迁移非法时返回 null），故调用方无需非空断言。
export function isOpenAgentRaisedPendingUserDecision(
	record: PersistedAgentRaisedPendingUserDecision | null | undefined,
): boolean {
	if (record == null || isHomeAgentUserDecision(record)) {
		return false;
	}
	if (record.status === "pending") {
		return true;
	}
	return (
		record.status === "answered" && !record.answerHandledConfirmation && record.answerDeliveryState !== "delivered"
	);
}

function getAgentRaisedPendingUserDecisionPath(workspaceId: string): string {
	// 防路径遍历：与 notification-log-store 同一守卫（workspace 目录必须是 workspaces 根的直接子目录）。
	// 本 store 的回答入口经 tRPC 从客户端 input 拿 workspaceId，故这条守卫是必需的、不是形式主义。
	const workspaceDirectory = resolve(getWorkspaceDirectoryPath(workspaceId));
	const workspacesRoot = resolve(getWorkspacesRootPath());
	if (dirname(workspaceDirectory) !== workspacesRoot) {
		throw new Error(
			`Refusing agent raised pending user decision access outside workspaces root for workspaceId: ${workspaceId}`,
		);
	}
	return join(workspaceDirectory, AGENT_RAISED_PENDING_USER_DECISION_FILENAME);
}

async function readRawDecisions(
	workspaceId: string,
	requireCompleteRead = false,
): Promise<PersistedAgentRaisedPendingUserDecision[]> {
	const path = getAgentRaisedPendingUserDecisionPath(workspaceId);
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
			return [];
		}
		throw error;
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw) as unknown;
	} catch (error) {
		if (requireCompleteRead) throw error;
		// 损坏容错：不让一份坏文件炸掉整个快照构建。代价是那些待答问题不再被重现（与「重复投递
		// 一个已答问题」相比，这是更安全的失败方向）。下一次写入会覆盖原文件：先另存原文。
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath: path,
			storeLabel: "agent-raised-pending-user-decisions",
			reason: describeUnreadablePersistedJsonFailure(error),
		});
		return [];
	}
	const parsed = persistedAgentRaisedPendingUserDecisionFileSchema.safeParse(parsedJson);
	if (requireCompleteRead && !parsed.success) throw parsed.error;
	if (!parsed.success) {
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath: path,
			storeLabel: "agent-raised-pending-user-decisions",
			reason: describeUnreadablePersistedJsonFailure(parsed.error),
		});
		return [];
	}
	return parsed.data;
}

async function writeDecisions(workspaceId: string, records: PersistedAgentRaisedPendingUserDecision[]): Promise<void> {
	await lockedFileSystem.writeJsonFileAtomic(getAgentRaisedPendingUserDecisionPath(workspaceId), records, {
		fileMode: 0o600,
		lock: null,
		durable: true,
	});
	for (const observer of answerDeliveryStateChangeObservers) observer(workspaceId, records);
}

const answerDeliveryStateChangeObservers = new Set<
	(workspaceId: string, records: PersistedAgentRaisedPendingUserDecision[]) => void
>();
export function observePendingUserDecisionAnswerDeliveryStateChanges(
	observer: (workspaceId: string, records: PersistedAgentRaisedPendingUserDecision[]) => void,
): () => void {
	answerDeliveryStateChangeObservers.add(observer);
	return () => {
		answerDeliveryStateChangeObservers.delete(observer);
	};
}

const writeQueueByWorkspaceId = new Map<string, Promise<unknown>>();

function enqueueWrite<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
	const previous = writeQueueByWorkspaceId.get(workspaceId) ?? Promise.resolve();
	const guardedOperation = async () => {
		await assertWorkspaceBackgroundStateWritesAreAllowed(workspaceId);
		return lockedFileSystem.withLock({ path: getAgentRaisedPendingUserDecisionPath(workspaceId) }, operation);
	};
	const next = previous.then(guardedOperation, guardedOperation);
	writeQueueByWorkspaceId.set(
		workspaceId,
		next.catch(() => undefined),
	);
	return next;
}

// Codex 与 Antigravity 具备精确的原生转录调用身份（call_id / step+toolIndex），
// 禁止按问题正文做模糊合并、跨后继跳跃或正文回落匹配，且需在 200 条裁剪时保留面板作答与显式取消事实。
function usesExactNativeTranscriptQuestionIdentity(agentId: string | null | undefined): boolean {
	return agentId === "codex" || agentId === "antigravity";
}

// 未答 / 未送达记录不裁剪。Codex / Antigravity 面板作答与显式取消在原生转录中可能只留下 aborted / canceled，关闭事实也必须保留。
function capDecisions(records: PersistedAgentRaisedPendingUserDecision[]): PersistedAgentRaisedPendingUserDecision[] {
	if (records.length <= MAX_RECORDS_PER_WORKSPACE) {
		return records;
	}
	const archived = archivedAnswers(
		records.flatMap((r) => (r.cockpitAnswer ? [r.cockpitAnswer.receipt.recordId] : [])),
	);
	return records.filter(
		(record, index) =>
			isHomeAgentUserDecision(record) ||
			(record.cockpitAnswer !== undefined && !archived.has(record.cockpitAnswer.receipt.recordId)) ||
			isOpenAgentRaisedPendingUserDecision(record) ||
			record.answerHandledConfirmation !== undefined ||
			(usesExactNativeTranscriptQuestionIdentity(record.agentId) &&
				(record.answer?.answerSource === "kanban_panel" || record.status === "dismissed")) ||
			index >= records.length - MAX_RECORDS_PER_WORKSPACE,
	);
}

export async function readAgentRaisedPendingUserDecisions(
	workspaceId: string,
	options: { requireCompleteRead?: boolean } = {},
): Promise<PersistedAgentRaisedPendingUserDecision[]> {
	return await readRawDecisions(workspaceId, options.requireCompleteRead);
}

export async function readAllAgentRaisedPendingUserDecisions(): Promise<
	Record<string, PersistedAgentRaisedPendingUserDecision[]>
> {
	const indexEntries = await listWorkspaceIndexEntries();
	const result: Record<string, PersistedAgentRaisedPendingUserDecision[]> = {};
	await Promise.all(
		indexEntries.map(async (entry) => {
			const records = await readRawDecisions(entry.workspaceId);
			if (records.length > 0) {
				result[entry.workspaceId] = records;
			}
		}),
	);
	return result;
}

// agent 提问的那一刻落库。同 decisionId 重复调用幂等（harness 重发同一 hook 不会落成两条）。
// 同 task 上出现新的待答决策时，把该 task 既有的 pending 记录置 superseded 并互相链接——UI 只
// 呈现最新那条，但审计轨迹保留。
async function resolveQuestionBinding(workspaceId: string, input: RecordAgentRaisedPendingUserDecisionInput) {
	const view = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId).catch(
		() => null,
	);
	const owner =
		input.workspaceTaskId ?? view?.sessions[input.taskId]?.taskConversationSessionMetadata?.workspaceTaskId;
	const card = view?.board?.columns
		.flatMap((column) => column.cards)
		.find((c) => (owner ? c.id === owner : resolveMainTaskConversationSessionId(c) === input.taskId));
	if (!card || card.createdAt > input.askedAt) return undefined;
	return { workspaceTaskId: card.id, taskCreatedAt: card.createdAt, conversationSessionId: input.taskId };
}

export async function recordAgentRaisedPendingUserDecision(
	workspaceId: string,
	input: RecordAgentRaisedPendingUserDecisionInput,
): Promise<PersistedAgentRaisedPendingUserDecision> {
	assertNotHomeAgentSession(input.taskId, input.workspaceTaskId);
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		const binding = await resolveQuestionBinding(workspaceId, input);
		const existing = records.find((record) => record.decisionId === input.decisionId);
		if (existing?.binding && binding && existing.binding.taskCreatedAt !== binding.taskCreatedAt)
			throw new Error("问题归属已变化");
		if (existing !== undefined) {
			return existing;
		}
		// 同一个问题被第二条路径观测到（另一个 hook、转录补录）时，它拿不到同一个 tool_use_id，会派生出
		// 另一个 decisionId。若按新决策处理，就会把用户眼前那条顶成 superseded，面板手里的 id 随即作废。
		// 正文完全相同、且旧的那条仍在等人答，就认定是同一次提问。
		const sameQuestionStillAwaitingAnswer = records.find(
			(record) =>
				!usesExactNativeTranscriptQuestionIdentity(input.agentId) &&
				record.taskId === input.taskId &&
				record.status === "pending" &&
				record.decisionKind === input.decisionKind &&
				record.questionMarkdown === input.questionMarkdown &&
				record.binding?.taskCreatedAt === binding?.taskCreatedAt &&
				record.nativeConversationSessionId === input.nativeConversationSessionId &&
				record.originRuntimeSessionIncarnationId === input.originRuntimeSessionIncarnationId &&
				JSON.stringify(resolveAgentRaisedPendingUserDecisionOrderedQuestions(record)) ===
					JSON.stringify(resolveAgentRaisedPendingUserDecisionOrderedQuestions(input)),
		);
		if (sameQuestionStillAwaitingAnswer !== undefined) {
			return sameQuestionStillAwaitingAnswer;
		}
		const nextRecord: PersistedAgentRaisedPendingUserDecision = {
			binding,
			...(input.nativeConversationSessionId
				? { nativeConversationSessionId: input.nativeConversationSessionId }
				: {}),
			decisionId: input.decisionId,
			taskId: input.taskId,
			workspaceId: input.workspaceId,
			agentId: input.agentId,
			sessionTransport: input.sessionTransport,
			decisionKind: input.decisionKind,
			questionMarkdown: input.questionMarkdown,
			options: input.options,
			allowsFreeformAnswer: input.allowsFreeformAnswer,
			orderedQuestions: input.orderedQuestions ?? [
				{
					decisionQuestionId: "question-0",
					headerMarkdown: null,
					questionMarkdown: input.questionMarkdown,
					selectionMode: "single",
					options: input.options,
					allowsFreeformAnswer: input.allowsFreeformAnswer,
				},
			],
			askedAt: input.askedAt,
			graceDeadlineAt: input.graceDeadlineAt,
			reclaimedAt: null,
			originRuntimeSessionIncarnationId: input.originRuntimeSessionIncarnationId,
			originTurnSequence: input.originTurnSequence,
			sourceHarnessSignal: input.sourceHarnessSignal,
			status: "pending",
			supersededByDecisionId: null,
			answer: null,
			pendingAnswerDraft: null,
			answerDeliveryState: "not_answered",
			answerDeliveryIdempotencyKey: buildAgentRaisedPendingUserDecisionAnswerDeliveryIdempotencyKey(
				input.decisionId,
			),
			lastAnswerDeliveryFailureReason: null,
			createdAt: input.askedAt,
			updatedAt: input.askedAt,
			payloadSchemaVersion: AGENT_RAISED_PENDING_USER_DECISION_SCHEMA_VERSION,
		};
		const withSuperseded = records.map((record) =>
			record.taskId === input.taskId && record.status === "pending" && !isHomeAgentUserDecision(record)
				? {
						...record,
						status: "superseded" as const,
						pendingAnswerDraft: null,
						supersededByDecisionId: input.decisionId,
						updatedAt: input.askedAt,
					}
				: record,
		);
		await writeDecisions(workspaceId, capDecisions([...withSuperseded, nextRecord]));
		return nextRecord;
	});
}

// 会话因到期被回收：把该 task 所有 pending 记录标上 reclaimedAt（状态仍是 pending——问题还等着人答，
// 只是提问它的那个进程没了）。
export async function markAgentRaisedPendingUserDecisionsReclaimed(
	workspaceId: string,
	taskId: string,
	reclaimedAt: number,
): Promise<number> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		let markedCount = 0;
		const nextRecords = records.map((record) => {
			if (
				record.taskId === taskId &&
				record.status === "pending" &&
				!isHomeAgentUserDecision(record) &&
				record.reclaimedAt === null
			) {
				markedCount += 1;
				return { ...record, reclaimedAt, updatedAt: reclaimedAt };
			}
			return record;
		});
		if (markedCount === 0) {
			return 0;
		}
		await writeDecisions(workspaceId, nextRecords);
		return markedCount;
	});
}

// 回收执行器在发送终止信号前的最后一拍取消本次终止时，撤销本次尝试写入的 reclaimedAt（严格按同一时间戳匹配，
// 不影响更早或更晚的真实回收记录）。
export async function unmarkAgentRaisedPendingUserDecisionsReclaimedForAbortedAttempt(
	workspaceId: string,
	taskId: string,
	reclaimedAt: number,
	restoredAt: number,
): Promise<number> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		let unmarkedCount = 0;
		const nextRecords = records.map((record) => {
			if (
				record.taskId === taskId &&
				record.status === "pending" &&
				!isHomeAgentUserDecision(record) &&
				record.reclaimedAt === reclaimedAt
			) {
				unmarkedCount += 1;
				return { ...record, reclaimedAt: null, updatedAt: restoredAt };
			}
			return record;
		});
		if (unmarkedCount === 0) {
			return 0;
		}
		await writeDecisions(workspaceId, nextRecords);
		return unmarkedCount;
	});
}

// 草稿允许空选与未完成问题；只有显式提交才进入 answer / 投递状态机。
export async function saveAgentRaisedPendingUserDecisionAnswerDraft(
	workspaceId: string,
	input: RuntimeSaveAgentRaisedPendingUserDecisionAnswerDraftRequest,
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	assertNotHomeAgentSession(input.taskId);
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		const existing = records.find((record) => record.decisionId === input.decisionId);
		if (isHomeAgentUserDecision(existing)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		if (existing && existing.taskId !== input.taskId) {
			throw new Error("草稿所属任务与问题不匹配");
		}
		if (!existing || existing.status !== "pending") return null;
		const orderedQuestions = resolveAgentRaisedPendingUserDecisionOrderedQuestions(existing);
		const seenQuestionIds = new Set<string>();
		for (const answer of input.orderedQuestionAnswers) {
			const question = orderedQuestions.find(
				(candidate) => candidate.decisionQuestionId === answer.decisionQuestionId,
			);
			if (!question || seenQuestionIds.has(answer.decisionQuestionId)) throw new Error("草稿包含未知或重复的问题");
			seenQuestionIds.add(answer.decisionQuestionId);
			if (
				answer.selectedOptionIds.some(
					(optionId) => !question.options.some((option) => option.optionId === optionId),
				) ||
				new Set(answer.selectedOptionIds).size !== answer.selectedOptionIds.length ||
				(question.selectionMode === "single" && answer.selectedOptionIds.length > 1)
			)
				throw new Error("草稿选项不符合问题的选择规则");
			if (!validOptionComments(question, answer.optionComments)) throw new Error("草稿评论与选项不匹配");
			if (!question.allowsFreeformAnswer && answer.freeformText) throw new Error("此问题不允许自由回答");
		}
		const savedAt = Date.now();
		const previousAnswerDraftEditVersion = existing.pendingAnswerDraft?.answerDraftEditVersion ?? -1;
		const answerDraftEditVersion =
			input.answerDraftEditVersion ?? Math.max(savedAt, previousAnswerDraftEditVersion + 1);
		// 重试与迟到请求只能确认已有版本，不能回滚更晚的编辑。
		if (answerDraftEditVersion <= previousAnswerDraftEditVersion) return existing;
		const saved: PersistedAgentRaisedPendingUserDecision = {
			...existing,
			pendingAnswerDraft: { orderedQuestionAnswers: input.orderedQuestionAnswers, savedAt, answerDraftEditVersion },
			updatedAt: savedAt,
		};
		await writeDecisions(
			workspaceId,
			records.map((record) => (record.decisionId === input.decisionId ? saved : record)),
		);
		return saved;
	});
}

// 驾驶舱在申请持久身份前预检，写端仍须按原生账本中的最新问题复核。
export function validOptionComments(
	question: RuntimeAgentRaisedDecisionQuestion,
	comments?: { optionId: string; text: string }[],
) {
	return (
		!comments ||
		(new Set(comments.map((c) => c.optionId)).size === comments.length &&
			comments.every((c) => question.options.some((o) => o.optionId === c.optionId)))
	);
}

export function orderedAnswerValidationError(
	questions: RuntimeAgentRaisedDecisionQuestion[],
	answers: NonNullable<AgentRaisedPendingUserDecisionAnswer["orderedQuestionAnswers"]>,
): string | null {
	if (
		!questions.length ||
		answers.length !== questions.length ||
		new Set(answers.map((a) => a.decisionQuestionId)).size !== questions.length
	)
		return "请完整回答每个问题";
	for (const [index, q] of questions.entries()) {
		const a = answers[index];
		if (
			!a ||
			q.decisionQuestionId !== a.decisionQuestionId ||
			!validOptionComments(q, a.optionComments) ||
			(!a.selectedOptionIds.length && !a.freeformText?.trim()) ||
			(!q.allowsFreeformAnswer && a.freeformText) ||
			(q.selectionMode === "single" && a.selectedOptionIds.length > 1) ||
			new Set(a.selectedOptionIds).size !== a.selectedOptionIds.length ||
			a.selectedOptionIds.some((id) => !q.options.some((o) => o.optionId === id))
		)
			return "答案与问题不匹配";
	}
	return null;
}

// 用户给出答案：原子写 answer + answerDeliveryState="answer_recorded"。
// 调用方**必须**在此之后才去恢复会话与投递（见计划 §7.4 的严格顺序：先作废计时、再动进程）。
// 已回答过的记录再次调用返回 null，绝不覆盖既有答案（幂等守门的第一道）。
export async function recordAgentRaisedPendingUserDecisionAnswer(
	workspaceId: string,
	decisionId: string,
	answer: AgentRaisedPendingUserDecisionAnswer,
	submission?: CockpitEvidence,
	preflight?: (decision: PersistedAgentRaisedPendingUserDecision) => Promise<void>,
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	const commit = () =>
		enqueueWrite(workspaceId, async () => {
			const records = await readRawDecisions(workspaceId, true);
			const existing = records.find((r) => r.decisionId === decisionId);
			if (isHomeAgentUserDecision(existing)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
			if (!existing || existing.status !== "pending") return null;
			if (submission && (!existing.binding || existing.decisionKind !== "ordinary_user_question"))
				throw new Error("该问题只能回原处确认");
			if (
				(existing.binding || answer.orderedQuestionAnswers) &&
				existing.decisionKind === "ordinary_user_question"
			) {
				const questions = resolveAgentRaisedPendingUserDecisionOrderedQuestions(existing);
				const answers = answer.orderedQuestionAnswers ?? [
					{ decisionQuestionId: questions[0]?.decisionQuestionId ?? "", ...answer },
				];
				const error = orderedAnswerValidationError(questions, answers);
				if (error) throw new Error(error);
			}
			await preflight?.(existing);
			if (submission) {
				if (getRequest(submission.receipt.requestId)) return null;
				const latest = readHandlingRecords()
					.reverse()
					.find(
						(r) =>
							r.receipt.itemId === submission.receipt.itemId &&
							r.receipt.occurrenceId === submission.receipt.occurrenceId &&
							r.receipt.revision === submission.receipt.revision &&
							r.action.kind !== "comment",
					);
				if (
					latest &&
					latest.action.kind !== "comment" &&
					"revisitAt" in latest.action &&
					latest.action.revisitAt > Date.now()
				)
					return null;
				const latestVersion = latest
					? "revisitAt" in latest.action
						? identity("due", latest.receipt.handlingVersion)
						: latest.receipt.handlingVersion
					: identity(existing.status, existing.answer?.answeredAt);
				if (
					submission.action.kind !== "answer" ||
					submission.action.expectedHandlingVersion !== latestVersion ||
					submission.receipt.revision !==
						identity(
							existing.decisionId,
							existing.binding,
							existing.decisionKind,
							existing.questionMarkdown,
							resolveAgentRaisedPendingUserDecisionOrderedQuestions(existing),
						)
				)
					return null;
				storeEvidence(submission, workspaceId);
			}
			const answered: PersistedAgentRaisedPendingUserDecision = {
				...existing,
				...(submission ? { cockpitAnswer: submission } : {}),
				status: "answered",
				pendingAnswerDraft: null,
				answer,
				answerDeliveryState: "answer_recorded",
				updatedAt: answer.answeredAt,
			};
			await writeDecisions(
				workspaceId,
				records.map((record) => (record.decisionId === decisionId ? answered : record)),
			);
			if (submission) confirmAnswer(submission.receipt.requestId);
			return answered;
		});
	return submission ? withRecordLock(commit) : commit();
}

// 推进答案投递状态机。合法迁移在此单点强制，故「已 delivered 又被要求投递」在存储层就被拒绝，
// 而不是指望每个调用方自己记得检查。
const ANSWER_DELIVERY_STATE_TRANSITIONS: Record<
	AgentRaisedPendingUserDecisionAnswerDeliveryState,
	readonly AgentRaisedPendingUserDecisionAnswerDeliveryState[]
> = {
	not_answered: ["answer_recorded"],
	answer_recorded: ["delivery_in_progress"],
	delivery_in_progress: ["delivered", "delivery_failed", "delivery_unconfirmed"],
	delivery_unconfirmed: ["delivered", "delivery_failed"],
	delivery_failed: ["delivery_in_progress", "delivery_unconfirmed", "delivered"],
	delivered: [],
};

export function isLegalAgentRaisedPendingUserDecisionAnswerDeliveryTransition(
	from: AgentRaisedPendingUserDecisionAnswerDeliveryState,
	to: AgentRaisedPendingUserDecisionAnswerDeliveryState,
): boolean {
	return ANSWER_DELIVERY_STATE_TRANSITIONS[from].includes(to);
}

export async function updateAgentRaisedPendingUserDecisionAnswerDeliveryState(
	workspaceId: string,
	decisionId: string,
	input: {
		answerDeliveryState: AgentRaisedPendingUserDecisionAnswerDeliveryState;
		updatedAt: number;
		lastAnswerDeliveryFailureReason?: string | null;
		expectedAttemptId?: string;
		answerDeliveryAttempt?: AgentRaisedPendingUserDecisionAnswerDeliveryAttempt;
		answerDeliveryAttemptPatch?: Partial<AgentRaisedPendingUserDecisionAnswerDeliveryAttempt>;
		answerDeliveryReconciliation?: PersistedAgentRaisedPendingUserDecision["answerDeliveryReconciliation"];
	},
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		const existing = records.find((record) => record.decisionId === decisionId);
		if (isHomeAgentUserDecision(existing)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		if (existing === undefined || existing.status !== "answered" || existing.answerHandledConfirmation) {
			return null;
		}
		const attempts = existing.answerDeliveryAttempts ?? [];
		if (input.expectedAttemptId !== undefined && attempts.at(-1)?.attemptId !== input.expectedAttemptId) return null;
		if (
			!(
				((input.expectedAttemptId && input.answerDeliveryAttemptPatch) || input.answerDeliveryReconciliation) &&
				existing.answerDeliveryState === input.answerDeliveryState
			) &&
			!isLegalAgentRaisedPendingUserDecisionAnswerDeliveryTransition(
				existing.answerDeliveryState,
				input.answerDeliveryState,
			)
		) {
			return null;
		}
		const updated: PersistedAgentRaisedPendingUserDecision = {
			...existing,
			answerDeliveryState: input.answerDeliveryState,
			...(input.answerDeliveryAttempt ? { answerDeliveryReconciliation: undefined } : {}),
			...(input.answerDeliveryReconciliation
				? { answerDeliveryReconciliation: input.answerDeliveryReconciliation }
				: {}),
			...(input.answerDeliveryAttempt
				? { answerDeliveryAttempts: [...attempts, input.answerDeliveryAttempt] }
				: input.answerDeliveryAttemptPatch
					? {
							answerDeliveryAttempts: attempts.map((attempt) =>
								attempt.attemptId === input.expectedAttemptId
									? { ...attempt, ...input.answerDeliveryAttemptPatch }
									: attempt,
							),
						}
					: {}),
			lastAnswerDeliveryFailureReason:
				input.lastAnswerDeliveryFailureReason !== undefined
					? input.lastAnswerDeliveryFailureReason
					: existing.lastAnswerDeliveryFailureReason,
			updatedAt: input.updatedAt,
		};
		await writeDecisions(
			workspaceId,
			records.map((record) => (record.decisionId === decisionId ? updated : record)),
		);
		return updated;
	});
}

export async function confirmAgentRaisedPendingUserDecisionAnswerHandled(
	workspaceId: string,
	decisionId: string,
	confirmedAt: number,
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	return enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId, true);
		const existing = records.find((record) => record.decisionId === decisionId);
		if (isHomeAgentUserDecision(existing)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		if (!existing || existing.status !== "answered" || existing.answerDeliveryState === "delivery_in_progress")
			return null;
		if (existing.answerHandledConfirmation) return existing;
		const confirmed = {
			...existing,
			answerHandledConfirmation: { confirmedAt, source: "kanban_panel_terminal_confirmation" as const },
			updatedAt: confirmedAt,
		};
		await writeDecisions(
			workspaceId,
			records.map((record) => (record === existing ? confirmed : record)),
		);
		return confirmed;
	});
}

export async function dismissAgentRaisedPendingUserDecision(
	workspaceId: string,
	decisionId: string,
	dismissedAt: number,
	dismissalSource: NonNullable<PersistedAgentRaisedPendingUserDecision["dismissalSource"]> = "kanban_panel",
	// 退回时调用方已持有本人处理记录锁。普通取消不产生退回证据。
	feedback?: CockpitEvidence,
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId, !!feedback);
		const existing = records.find((record) => record.decisionId === decisionId);
		if (isHomeAgentUserDecision(existing)) throw new Error(HOME_AGENT_RETIRED_EXECUTION_ERROR);
		if (existing === undefined || existing.status !== "pending") {
			return null;
		}
		if (feedback) {
			if (
				feedback.action.kind !== "returnQuestion" ||
				!existing.binding ||
				existing.decisionKind !== "ordinary_user_question" ||
				feedback.receipt.revision !==
					identity(
						existing.decisionId,
						existing.binding,
						existing.decisionKind,
						existing.questionMarkdown,
						resolveAgentRaisedPendingUserDecisionOrderedQuestions(existing),
					)
			)
				return null;
			storeEvidence(feedback, workspaceId);
		}
		const dismissed: PersistedAgentRaisedPendingUserDecision = {
			...existing,
			...(feedback ? { cockpitAnswer: feedback } : {}),
			status: "dismissed",
			pendingAnswerDraft: null,
			dismissalSource,
			updatedAt: dismissedAt,
		};
		await writeDecisions(
			workspaceId,
			records.map((record) => (record.decisionId === decisionId ? dismissed : record)),
		);
		if (feedback) confirmAnswer(feedback.receipt.requestId);
		return dismissed;
	});
}

export async function clearAgentRaisedPendingUserDecisions(workspaceId: string): Promise<void> {
	await enqueueWrite(workspaceId, async () => {
		await writeDecisions(workspaceId, []);
	});
}

// 旧版本曾把同一次提问落成两条（见 recordAgentRaisedPendingUserDecision 的正文去重注释）：前一条被
// 后一条顶成 superseded，而 UI 可能还拿着前一条的 id。沿 supersededByDecisionId 链，只在后继正文
// **完全相同**时继续走——那是同一次提问的重复记录；正文不同就是 agent 真的问了新问题，停在原处。
export function resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession(
	records: readonly PersistedAgentRaisedPendingUserDecision[],
	decisionId: string,
): PersistedAgentRaisedPendingUserDecision | undefined {
	let current = records.find((record) => record.decisionId === decisionId);
	const visitedDecisionIds = new Set<string>();
	while (current?.status === "superseded" && current.supersededByDecisionId !== null) {
		if (visitedDecisionIds.has(current.decisionId)) {
			break;
		}
		visitedDecisionIds.add(current.decisionId);
		const successorDecisionId = current.supersededByDecisionId;
		const successor = records.find((record) => record.decisionId === successorDecisionId);
		if (
			usesExactNativeTranscriptQuestionIdentity(current.agentId) ||
			isHomeAgentUserDecision(current) ||
			successor === undefined ||
			successor.binding !== undefined ||
			current.binding !== undefined ||
			successor.nativeConversationSessionId !== current.nativeConversationSessionId ||
			successor.originRuntimeSessionIncarnationId !== current.originRuntimeSessionIncarnationId ||
			successor.decisionKind !== current.decisionKind ||
			successor.allowsFreeformAnswer !== current.allowsFreeformAnswer ||
			JSON.stringify(successor.options) !== JSON.stringify(current.options) ||
			((successor.orderedQuestions?.length !== 1 || current.orderedQuestions?.length !== 1) &&
				JSON.stringify(successor.orderedQuestions) !== JSON.stringify(current.orderedQuestions)) ||
			successor.questionMarkdown !== current.questionMarkdown
		) {
			break;
		}
		current = successor;
	}
	return current;
}

function matchesAgentTerminalResolutionByQuestionText(
	record: PersistedAgentRaisedPendingUserDecision,
	resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
): boolean {
	if (resolution.answersForQuestions.length === 0) {
		return false;
	}
	const recordedQuestionTexts = resolveAgentRaisedPendingUserDecisionOrderedQuestions(record).map(
		(question) => question.questionMarkdown,
	);
	return (
		recordedQuestionTexts.length === resolution.answersForQuestions.length &&
		resolution.answersForQuestions.every((answer, index) => recordedQuestionTexts[index] === answer.questionText)
	);
}

// 把 harness 回传的原文答案映射成面板同构的逐问答案：能对上选项标签的记成 selectedOptionIds，
// 对不上的（「Other」里手打的文字）记成 freeformText。多选拼接串的切分规则（标签本身可能含「, 」）
// 见 splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText，问答记录展示共用同一函数。
function mapAgentTerminalAnswersOntoRecordedQuestions(
	record: PersistedAgentRaisedPendingUserDecision,
	resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
): NonNullable<AgentRaisedPendingUserDecisionAnswer["orderedQuestionAnswers"]> {
	return resolveAgentRaisedPendingUserDecisionOrderedQuestions(record).map((question, index) => {
		const answerText = resolution.answersForQuestions[index]?.answerText ?? null;
		if (answerText === null) {
			return { decisionQuestionId: question.decisionQuestionId, selectedOptionIds: [], freeformText: null };
		}
		const optionIdByLabel = new Map(question.options.map((option) => [option.label, option.optionId]));
		const { selectedOptionLabels, freeformAnswerText } =
			splitAgentTerminalAnswerTextIntoSelectedOptionLabelsAndFreeformAnswerText(answerText, [
				...optionIdByLabel.keys(),
			]);
		return {
			decisionQuestionId: question.decisionQuestionId,
			selectedOptionIds: selectedOptionLabels.flatMap((label) => {
				const optionId = optionIdByLabel.get(label);
				return optionId === undefined ? [] : [optionId];
			}),
			freeformText: freeformAnswerText,
		};
	});
}

// 用户直接在 agent 终端里作答 / 拒答：了结 status=pending 的记录。
// Codex 同一原生会话、精确调用的完整真实答案还能取代尚未确认送达的面板答案；已送达答案继续保护。
// 面板投递时发出的 Esc 不含完整答案，必须忽略，否则会把刚记下的面板答案冲掉。
// 完整 Codex 转录可显式按精确调用身份回填 superseded 的真实答案；不会沿后继链或按正文匹配。
// 定位顺序：tool_use_id（沿重复记录链走到仍在等答的那条）→ 同 task 仍在等答、且逐问正文完全一致的最近一条。
export async function resolveAgentRaisedUserQuestionFromAgentTerminal(
	workspaceId: string,
	input: {
		taskId: string;
		resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload;
		resolvedAt: number;
		allowSupersededCodexAnswerRecoveryFromTranscript?: boolean;
		allowSupersededTranscriptAnswerRecovery?: boolean;
	},
): Promise<PersistedAgentRaisedPendingUserDecision | null> {
	return await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		const { taskId, resolution, resolvedAt } = input;
		const decisionIdFromToolUseId =
			resolution.decisionSourceId !== null ? `${taskId}:${resolution.decisionSourceId}` : null;
		const matchedByToolUseId =
			decisionIdFromToolUseId !== null
				? resolveAgentRaisedPendingUserDecisionThroughDuplicateSupersession(records, decisionIdFromToolUseId)
				: undefined;
		const allowSupersededTranscriptAnswerRecovery =
			input.allowSupersededTranscriptAnswerRecovery === true ||
			input.allowSupersededCodexAnswerRecoveryFromTranscript === true;
		const canRecoverSupersededTranscriptAnswer =
			allowSupersededTranscriptAnswerRecovery &&
			usesExactNativeTranscriptQuestionIdentity(resolution.sourceAgentId) &&
			resolution.resolutionKind === "answered_in_agent_terminal" &&
			matchedByToolUseId !== undefined &&
			matchedByToolUseId.agentId === resolution.sourceAgentId &&
			matchedByToolUseId.status === "superseded" &&
			matchedByToolUseId.decisionId === decisionIdFromToolUseId;
		const canReplaceUndeliveredPanelAnswerWithNativeTerminalAnswer =
			usesExactNativeTranscriptQuestionIdentity(resolution.sourceAgentId) &&
			resolution.resolutionKind === "answered_in_agent_terminal" &&
			matchedByToolUseId !== undefined &&
			matchedByToolUseId.agentId === resolution.sourceAgentId &&
			matchedByToolUseId.decisionId === decisionIdFromToolUseId &&
			matchedByToolUseId.status === "answered" &&
			matchedByToolUseId.answer !== null &&
			matchedByToolUseId.answer.answerSource !== "agent_terminal" &&
			(matchedByToolUseId.answerDeliveryState === "answer_recorded" ||
				matchedByToolUseId.answerDeliveryState === "delivery_in_progress" ||
				matchedByToolUseId.answerDeliveryState === "delivery_failed" ||
				matchedByToolUseId.answerDeliveryState === "delivery_unconfirmed") &&
			typeof resolution.nativeConversationSessionId === "string" &&
			resolution.nativeConversationSessionId.length > 0 &&
			resolution.nativeConversationSessionId === matchedByToolUseId.nativeConversationSessionId &&
			matchesAgentTerminalResolutionByQuestionText(matchedByToolUseId, resolution) &&
			resolution.answersForQuestions.every(
				(answer) => typeof answer.answerText === "string" && answer.answerText.trim().length > 0,
			);
		const target =
			matchedByToolUseId?.status === "pending" ||
			canRecoverSupersededTranscriptAnswer ||
			canReplaceUndeliveredPanelAnswerWithNativeTerminalAnswer
				? matchedByToolUseId
				: records
						.filter(
							(record) =>
								!usesExactNativeTranscriptQuestionIdentity(resolution.sourceAgentId) &&
								!usesExactNativeTranscriptQuestionIdentity(record.agentId) &&
								record.taskId === taskId &&
								record.status === "pending" &&
								record.decisionKind === "ordinary_user_question" &&
								matchesAgentTerminalResolutionByQuestionText(record, resolution),
						)
						.at(-1);
		if (target === undefined || isHomeAgentUserDecision(target)) {
			return null;
		}
		if (
			resolution.nativeConversationSessionId &&
			target.nativeConversationSessionId &&
			resolution.nativeConversationSessionId !== target.nativeConversationSessionId
		)
			return null;
		if (
			resolution.resolutionKind === "interrupted_without_answer" ||
			resolution.resolutionKind === "failed_without_answer"
		) {
			const hasNewPartialAnswer =
				!target.pendingAnswerDraft && resolution.answersForQuestions.some((answer) => answer.answerText !== null);
			if (target.nativeToolCallOutcome === resolution.resolutionKind && !hasNewPartialAnswer) return target;
			const partialAnswers = mapAgentTerminalAnswersOntoRecordedQuestions(target, resolution);
			const pending: PersistedAgentRaisedPendingUserDecision = {
				...target,
				nativeToolCallOutcome: resolution.resolutionKind,
				updatedAt: Math.max(target.updatedAt, resolvedAt),
				...(target.pendingAnswerDraft ||
				!resolution.answersForQuestions.some((answer) => answer.answerText !== null)
					? {}
					: {
							pendingAnswerDraft: {
								orderedQuestionAnswers: partialAnswers,
								savedAt: resolvedAt,
								answerDraftEditVersion: resolvedAt,
							},
						}),
			};
			await writeDecisions(
				workspaceId,
				records.map((record) => (record.decisionId === target.decisionId ? pending : record)),
			);
			return pending;
		}
		const resolved: PersistedAgentRaisedPendingUserDecision =
			resolution.resolutionKind === "answered_in_agent_terminal"
				? (() => {
						const orderedQuestionAnswers = mapAgentTerminalAnswersOntoRecordedQuestions(target, resolution);
						return {
							...target,
							status: "answered",
							supersededByDecisionId: null,
							pendingAnswerDraft: null,
							answer: {
								selectedOptionIds: orderedQuestionAnswers[0]?.selectedOptionIds ?? [],
								freeformText: orderedQuestionAnswers[0]?.freeformText ?? null,
								orderedQuestionAnswers,
								answeredAt: resolvedAt,
								answerSource: "agent_terminal",
								agentTerminalAnswersForQuestions: resolution.answersForQuestions,
							},
							// 答案本来就是 agent 自己收下的，不存在投递环节。
							answerDeliveryState: "delivered",
							lastAnswerDeliveryFailureReason: null,
							updatedAt: resolvedAt,
						};
					})()
				: {
						...target,
						status: "dismissed",
						pendingAnswerDraft: null,
						dismissalSource: "agent_terminal",
						updatedAt: resolvedAt,
					};
		await writeDecisions(
			workspaceId,
			records.map((record) => (record.decisionId === target.decisionId ? resolved : record)),
		);
		return resolved;
	});
}

// 历史已存在后继已答记录时，重新补录旧调用也不能把旧问题复活。仅对同一原生对话、时间更早的调用生效。
export async function supersedeEarlierTranscriptUserQuestions(
	workspaceId: string,
	input: {
		agentId: "codex" | "antigravity";
		taskId: string;
		nativeConversationSessionId: string;
		latestDecisionId: string;
		latestAskedAt: number;
	},
): Promise<void> {
	await enqueueWrite(workspaceId, async () => {
		const records = await readRawDecisions(workspaceId);
		const next = records.map(
			(record): PersistedAgentRaisedPendingUserDecision =>
				record.taskId === input.taskId &&
				record.agentId === input.agentId &&
				!isHomeAgentUserDecision(record) &&
				record.status === "pending" &&
				record.nativeConversationSessionId === input.nativeConversationSessionId &&
				record.decisionId !== input.latestDecisionId &&
				record.askedAt <= input.latestAskedAt
					? {
							...record,
							status: "superseded",
							supersededByDecisionId: input.latestDecisionId,
							pendingAnswerDraft: null,
							updatedAt: input.latestAskedAt,
						}
					: record,
		);
		if (next.some((record, index) => record !== records[index])) await writeDecisions(workspaceId, next);
	});
}

export async function supersedeEarlierCodexUserQuestionsFromTranscript(
	workspaceId: string,
	input: {
		taskId: string;
		nativeConversationSessionId: string;
		latestDecisionId: string;
		latestAskedAt: number;
	},
): Promise<void> {
	await supersedeEarlierTranscriptUserQuestions(workspaceId, {
		...input,
		agentId: "codex",
	});
}

export function withAgentRaisedPendingUserDecisionWritesPaused<T>(
	workspaceIds: string[],
	action: () => Promise<T>,
): Promise<T> {
	const [first, ...rest] = workspaceIds;
	if (!first) return action();
	const previous = writeQueueByWorkspaceId.get(first) ?? Promise.resolve();
	const next = previous.then(
		() => withAgentRaisedPendingUserDecisionWritesPaused(rest, action),
		() => withAgentRaisedPendingUserDecisionWritesPaused(rest, action),
	);
	writeQueueByWorkspaceId.set(
		first,
		next.catch(() => undefined),
	);
	return next;
}

export async function mergeTransferredAgentRaisedPendingUserDecisionsWithinPausedWrites(
	workspaceId: string,
	sourceSnapshotText: string,
): Promise<void> {
	const incoming = persistedAgentRaisedPendingUserDecisionFileSchema.parse(JSON.parse(sourceSnapshotText));
	const path = getAgentRaisedPendingUserDecisionPath(workspaceId);
	await lockedFileSystem.withLock({ path, type: "file" }, async () => {
		const merged = await readRawDecisions(workspaceId, true);
		for (const original of incoming) {
			const previous = merged.find((entry) => entry.decisionId === original.decisionId);
			if (
				previous &&
				(previous.taskId !== original.taskId ||
					previous.nativeConversationSessionId !== original.nativeConversationSessionId)
			)
				throw new Error("待答问题身份不一致，未覆盖答案。");
			if (!previous) merged.push({ ...original, workspaceId });
		}
		await lockedFileSystem.writeJsonFileAtomic(path, capDecisions(merged), {
			lock: null,
			durable: true,
			fileMode: 0o600,
		});
	});
}
