import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { readTranscriptRecord } from "../agent-session-history/bounded-agent-transcript-reader";
import { readCodexExecQuestionInput } from "../agent-session-history/codex-exec-user-question";
import { readCodexQuestionTranscriptRecords } from "../agent-session-history/codex-user-question-transcript-recovery";
import {
	type RuntimeAgentRaisedUserDecisionHistoryEntry,
	type RuntimeTaskChatMessage,
	type RuntimeTaskConversationHistoryPageResponse,
	type RuntimeTaskSessionSummary,
	runtimeTaskAgentUserDecisionSchema,
} from "../core/api-contract";
import { logTuiFreezeWarning } from "../diagnostics/tui-freeze-logger";
import { lockedFileSystem } from "../fs/locked-file-system";
import { parseCodexNativeQuestions } from "./codex-native-chat-decisions";
import { bindingDirectory, readBoundCodexThreadForRecovery } from "./codex-native-chat-owner";

// 只存题面和已确认写出的回答。没有待答、审批、草稿或可供重发的请求参数。
const snapshot = runtimeTaskAgentUserDecisionSchema
	.pick({
		decisionId: true,
		questions: true,
		resolvedAnswers: true,
		resolvedAt: true,
		nativeTurnId: true,
		nativeItemId: true,
	})
	.required({ questions: true })
	.extend({ askedAt: z.number() });
type QuestionSnapshot = z.infer<typeof snapshot>;

function collectQuestions(messages: readonly RuntimeTaskChatMessage[], includePending: boolean): QuestionSnapshot[] {
	return messages.flatMap(({ meta, createdAt }) => {
		const decision = meta?.userDecision;
		if (
			meta?.source !== "codex_app_server" ||
			decision?.kind !== "elicitation_form" ||
			!decision.questions?.length ||
			(!includePending && !decision.resolvedOutcome)
		)
			return [];
		return [
			{
				decisionId: decision.decisionId,
				askedAt: createdAt,
				nativeTurnId: decision.nativeTurnId,
				nativeItemId: decision.nativeItemId,
				questions: decision.questions,
				resolvedAt: decision.resolvedAt,
				resolvedAnswers: decision.resolvedOutcome === "selected" ? decision.resolvedAnswers : undefined,
			},
		];
	});
}

// 同一归属只有原生宿主可写。按顺序原子替换，避免早先的未答快照盖掉随后确认的答案。
const writes = new Map<string, Promise<void>>();
async function readSnapshot(path: string, thread: string) {
	try {
		return z
			.object({ thread: z.literal(thread), questions: z.array(snapshot) })
			.parse(JSON.parse(await readFile(path, "utf8"))).questions;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function saveCodexQuestionHistory(
	workspaceId: string,
	taskId: string,
	taskCreatedAt: number,
	thread: string,
	messages: readonly RuntimeTaskChatMessage[],
) {
	const path = join(bindingDirectory(workspaceId, taskId, taskCreatedAt), "questions.json");
	const questions = collectQuestions(messages, true);
	const write = (writes.get(path) ?? Promise.resolve())
		.then(async () => {
			// 历史重播不一定完整。只更新同一请求，不以空内存覆盖磁盘记录或撤销已确认的答案。
			const prior = await readSnapshot(path, thread);
			const merged = new Map(prior?.map((row) => [row.decisionId, row]));
			for (const row of questions) {
				const original = merged.get(row.decisionId);
				if (!original?.resolvedAnswers && (!original?.resolvedAt || row.resolvedAnswers))
					merged.set(row.decisionId, row);
			}
			await lockedFileSystem.writeJsonFileAtomic(
				path,
				{ thread, questions: [...merged.values()].sort((a, b) => a.askedAt - b.askedAt) },
				{ fileMode: 0o600 },
			);
		})
		.catch(() => logTuiFreezeWarning(`Codex 原生问答记录保存失败 taskId=${taskId}`))
		.finally(() => {
			if (writes.get(path) === write) writes.delete(path);
		});
	writes.set(path, write);
	return write;
}

// 旧版没有快照。仅认单个静态调用与同一外层 call_id 的结果，不运行 exec，不把内层 exec-* 猜配给外层。
function legacyQuestions(records: Record<string, unknown>[], thread: string, taskCreatedAt: number) {
	const calls = new Map<string, { askedAt: number; nested: boolean; input: unknown; turnId?: string }>();
	let turnId: string | undefined;
	const results = new Map<string, QuestionSnapshot>();
	const seenOutputs = new Set<string>();
	const ambiguous = new Set<string>();
	for (const record of records) {
		const p = readTranscriptRecord(record.payload);
		if (record.type === "session_meta") turnId = undefined;
		if (record.type === "turn_context") turnId = typeof p?.turn_id === "string" ? p.turn_id : undefined;
		if (record.type !== "response_item" || !p || typeof p.call_id !== "string" || !p.call_id) continue;
		const id = p.call_id;
		const time = Date.parse(String(record.timestamp));
		if (!Number.isFinite(time) || time < taskCreatedAt) continue;
		if (p.type === "custom_tool_call" || p.type === "function_call") {
			if (calls.has(id)) ambiguous.add(id);
			const nested = p.type === "custom_tool_call";
			calls.set(id, { askedAt: time, nested, turnId, input: nested ? p.input : p.arguments });
			continue;
		}
		const call = calls.get(id);
		if (
			!call ||
			time < call.askedAt ||
			typeof call.input !== "string" ||
			p.type !== (call.nested ? "custom_tool_call_output" : "function_call_output")
		)
			continue;
		if (seenOutputs.has(id)) ambiguous.add(id);
		seenOutputs.add(id);
		try {
			const input = call.nested
				? readCodexExecQuestionInput(call.input)
				: readTranscriptRecord(JSON.parse(call.input));
			const questions = parseCodexNativeQuestions(input?.questions);
			if (!questions) continue;
			const row: QuestionSnapshot = {
				decisionId: `transcript:${thread}:${id}`,
				askedAt: call.askedAt,
				nativeItemId: id,
				nativeTurnId: call.turnId,
				resolvedAt: time,
				questions,
			};
			// 有同一调用的终态但不能核实答案时，仍能展示题面。
			results.set(id, row);
			const output = readTranscriptRecord(typeof p.output === "string" ? JSON.parse(p.output) : p.output);
			if (!output) continue;
			// 中断结果可能残留默认选项，不将其当作作答证据。
			if (
				output.aborted === true ||
				output.cancelled === true ||
				output.canceled === true ||
				["aborted", "cancelled", "canceled", "interrupted"].includes(String(output.status))
			) {
				continue;
			}
			const answers = readTranscriptRecord(output.answers);
			if (!answers || Object.keys(output).length !== 1 || Object.keys(answers).length !== questions.length) continue;
			const parsed = snapshot.safeParse({
				...row,
				resolvedAnswers: Object.fromEntries(
					questions.map(({ id }) => [id, readTranscriptRecord(answers[id])?.answers]),
				),
			});
			const values = parsed.data?.resolvedAnswers;
			if (
				parsed.success &&
				values &&
				questions.every((q) => {
					const list = values[q.id];
					return (
						list &&
						(q.multiple || list.length === 1) &&
						list.every((a) => q.freeText || q.options.some((o) => o.label === a))
					);
				})
			)
				results.set(id, parsed.data);
		} catch {
			// 脚本、参数或输出缺少可验证的结构，不能据此推断选择。
		}
	}
	return [...results]
		.filter(([id]) => !ambiguous.has(id))
		.map(([, row]) => row)
		.sort((a, b) => a.askedAt - b.askedAt);
}

export async function readCodexQuestionHistory(
	workspaceId: string,
	taskCreatedAt: number,
	summary: Pick<
		RuntimeTaskSessionSummary,
		| "taskId"
		| "sessionTransport"
		| "agentNativeConversationSessionIdentity"
		| "codexConversationStorageHomeDirectoryPath"
	>,
): Promise<RuntimeTaskChatMessage[]> {
	const { taskId, agentNativeConversationSessionIdentity: identity } = summary;
	if (summary.sessionTransport !== "codex_app_server_subprocess" || identity?.sourceAgentId !== "codex") return [];
	const thread = identity.nativeSessionId;
	try {
		if ((await readBoundCodexThreadForRecovery(workspaceId, taskId, taskCreatedAt)) !== thread) return [];
		const path = join(bindingDirectory(workspaceId, taskId, taskCreatedAt), "questions.json");
		await writes.get(path);
		let questions = await readSnapshot(path, thread);
		if (!questions) {
			const { records, coverage } = await readCodexQuestionTranscriptRecords(
				{
					sessionId: thread,
					transcriptPath: identity.transcriptPath,
					homeDirectoryPath: summary.codexConversationStorageHomeDirectoryPath,
				},
				true,
			);
			questions = coverage === "complete" ? legacyQuestions(records, thread, taskCreatedAt) : [];
		}
		// 连上新进程后，旧的未决记录也只能回看。绝不向 broker 重新注册。
		return questions.map(({ askedAt, ...decision }) => ({
			id: `codex-question-${decision.decisionId}`,
			role: "status",
			createdAt: askedAt,
			content: "Codex 提问",
			meta: {
				messageKind: "acp_elicitation_request",
				source: "codex_app_server",
				userDecision: {
					...decision,
					kind: "elicitation_form",
					options: [],
					resolvedOutcome: decision.resolvedAnswers ? "selected" : "cancelled",
					resolvedOptionId: null,
				},
			},
		}));
	} catch {
		logTuiFreezeWarning(`Codex 原生问答记录读取失败 taskId=${taskId}`);
		return [];
	}
}

// 只在原生转录所覆盖的时间段补入题面。已有同一次调用的结构化卡时，用已核实的结果取代它。
export function includeCodexQuestionsOnHistoryPage(
	page: RuntimeTaskConversationHistoryPageResponse,
	questions: readonly RuntimeTaskChatMessage[],
	olderPage: boolean,
	beforeQuestionAt?: number,
) {
	if (
		!questions.length ||
		page.unavailabilityReason === "identity_mismatch" ||
		page.unavailabilityReason === "snapshot_invalid"
	)
		return;
	const first = page.nextCursor ? (page.messages[0]?.createdAt ?? Infinity) : -Infinity;
	// 新页首条记录同时是前一页的排他上界，覆盖 RPC 与原生工具落盘之间的时间差。
	const last = beforeQuestionAt ?? (olderPage ? (page.messages.at(-1)?.createdAt ?? -Infinity) + 1 : Infinity);
	const existing = new Set(page.messages.map((m) => m.meta?.userDecision?.decisionId));
	const incoming = questions.filter(
		(m) =>
			m.createdAt >= first &&
			m.createdAt < last &&
			m.meta?.userDecision?.resolvedOutcome &&
			!existing.has(m.meta.userDecision.decisionId),
	);
	if (!incoming.length) return;
	const ids = new Set(incoming.map((m) => m.meta?.userDecision?.nativeItemId).filter(Boolean));
	page.messages = page.messages.filter((m) => {
		const display = m.meta?.structuredDecisionDisplay;
		return display?.decisionToolName !== "request_user_input" || !display.toolCallId || !ids.has(display.toolCallId);
	});
	page.messages.push(...incoming);
	page.messages.sort((a, b) => a.createdAt - b.createdAt);
	if (page.availability === "unavailable") {
		page.availability = "partially_available";
		page.notice = "原生对话历史尚未核验，当前只显示已核验的问卷。";
		delete page.unavailabilityReason;
	}
}

export function orderedCodexQuestions(questions: QuestionSnapshot["questions"]) {
	return questions.map((q) => ({
		decisionQuestionId: q.id,
		headerMarkdown: q.header ?? null,
		questionMarkdown: q.question,
		selectionMode: q.multiple ? ("multiple" as const) : ("single" as const),
		options: q.options.map((option, index) => ({ ...option, optionId: String(index) })),
		allowsFreeformAnswer: q.freeText,
	}));
}

export function buildCodexQuestionHistoryEntries(
	taskId: string,
	messages: readonly RuntimeTaskChatMessage[],
): RuntimeAgentRaisedUserDecisionHistoryEntry[] {
	return collectQuestions(messages, false).map(({ decisionId, askedAt, questions, resolvedAt, resolvedAnswers }) => {
		const legacy = decisionId.startsWith("transcript:");
		return {
			historyEntryId: legacy ? decisionId : `codex:${decisionId}`,
			taskId,
			recordSource: legacy ? "agent_conversation_transcript" : "codex_app_server",
			decisionKind: "ordinary_user_question",
			askedAt,
			resolvedAt: resolvedAt ?? null,
			resolution: resolvedAnswers ? "answered_in_native_session" : "native_question_without_confirmed_answer",
			orderedQuestions: orderedCodexQuestions(questions),
			questionAnswers: resolvedAnswers
				? questions.map((q) => {
						const labels = new Set(q.options.map((o) => o.label));
						const values = resolvedAnswers[q.id] ?? [];
						return {
							decisionQuestionId: q.id,
							selectedOptionLabels: values.filter((value) => labels.has(value)),
							freeformAnswerText: values.filter((value) => !labels.has(value)).join("\n") || null,
							notesText: null,
						};
					})
				: [],
			answerDeliveryState: null,
		};
	});
}
