// Antigravity（agy）原生转录中 ask_question 工具调用与回答步骤的纯函数载荷提取。
//
// 原生 transcript_full.jsonl 形态：
// - 提问：source="MODEL", type="PLANNER_RESPONSE", status="DONE",
//   tool_calls[toolCallIndex] = { name: "ask_question", args: { questions: [{ question, options, is_multi_select? }] } }
// - 结局：step_index = plannerStepIndex + 1 + toolCallIndex, source="MODEL", type="GENERIC",
//   status="DONE" | "CANCELED" | "ERROR", content 为头部元数据（Created At / Completed At / Duration）
//   后接逐问回答（A1: ... / A2: ...）或取消原因（Step was canceled）。
import type {
	RuntimeAgentRaisedDecisionOption,
	RuntimeAgentRaisedDecisionQuestion,
	RuntimeAgentRaisedUserQuestionAgentTerminalAnswerForQuestion,
	RuntimeAgentRaisedUserQuestionPayload,
	RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload,
} from "../core/api-contract";

function readRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asNonEmptyString(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function asNonBlankVerbatimString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

interface ParsedAntigravityQuestion {
	header: string | null;
	question: string;
	multiSelect: boolean;
	options: Array<{ label: string; description: string | null; previewText: string | null }>;
}

function parseAntigravityQuestions(toolInput: Record<string, unknown>): ParsedAntigravityQuestion[] | null {
	const rawQuestions = toolInput.questions;
	if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;
	const parsed: ParsedAntigravityQuestion[] = [];
	for (const rawQuestion of rawQuestions) {
		const questionRecord = readRecord(rawQuestion);
		if (!questionRecord) return null;
		const question = asNonEmptyString(questionRecord.question);
		if (!question) return null;
		const rawOptions = Array.isArray(questionRecord.options) ? questionRecord.options : [];
		const options: ParsedAntigravityQuestion["options"] = [];
		for (const rawOption of rawOptions) {
			if (typeof rawOption === "string") {
				const label = asNonEmptyString(rawOption);
				if (label) options.push({ label, description: null, previewText: null });
				continue;
			}
			const optionRecord = readRecord(rawOption);
			const label = optionRecord ? asNonEmptyString(optionRecord.label) : null;
			if (!label) continue;
			options.push({
				label,
				description: optionRecord ? asNonEmptyString(optionRecord.description) : null,
				previewText: optionRecord ? asNonBlankVerbatimString(optionRecord.preview) : null,
			});
		}
		parsed.push({
			header: asNonEmptyString(questionRecord.header),
			question,
			multiSelect: questionRecord.is_multi_select === true || questionRecord.multiSelect === true,
			options,
		});
	}
	return parsed.length === rawQuestions.length ? parsed : null;
}

function renderAntigravityQuestionMarkdown(questions: readonly ParsedAntigravityQuestion[]): string {
	if (questions.length === 1) {
		const only = questions[0] as ParsedAntigravityQuestion;
		return only.header ? `**${only.header}**\n\n${only.question}` : only.question;
	}
	return questions
		.map((entry, index) => {
			const heading = entry.header
				? `${index + 1}. **${entry.header}** — ${entry.question}`
				: `${index + 1}. ${entry.question}`;
			const optionLines = entry.options.map((option) =>
				option.description ? `   - ${option.label}：${option.description}` : `   - ${option.label}`,
			);
			return [heading, ...optionLines].join("\n");
		})
		.join("\n\n");
}

export function buildAntigravityUserQuestionCallId(stepIndex: number, toolCallIndex: number): string {
	return `step:${stepIndex}:tool:${toolCallIndex}`;
}

export function buildAntigravityUserQuestionDecisionSourceId(input: {
	nativeConversationSessionId?: string;
	stepIndex: number;
	toolCallIndex: number;
}): string {
	const callId = buildAntigravityUserQuestionCallId(input.stepIndex, input.toolCallIndex);
	const nativeSessionId = asNonEmptyString(input.nativeConversationSessionId);
	return nativeSessionId ? `${nativeSessionId}:${callId}` : callId;
}

export function extractAntigravityUserQuestionPayload(input: {
	stepIndex: number;
	toolCallIndex: number;
	toolInput: Record<string, unknown> | null;
	nativeConversationSessionId?: string;
}): RuntimeAgentRaisedUserQuestionPayload | null {
	if (
		!Number.isInteger(input.stepIndex) ||
		input.stepIndex < 0 ||
		!Number.isInteger(input.toolCallIndex) ||
		input.toolCallIndex < 0 ||
		!input.toolInput
	) {
		return null;
	}
	const questions = parseAntigravityQuestions(input.toolInput);
	if (!questions || questions.length === 0) return null;
	const nativeConversationSessionId = asNonEmptyString(input.nativeConversationSessionId) ?? undefined;
	const decisionSourceId = buildAntigravityUserQuestionDecisionSourceId({
		nativeConversationSessionId,
		stepIndex: input.stepIndex,
		toolCallIndex: input.toolCallIndex,
	});
	const isSingleQuestion = questions.length === 1;
	const singleQuestion = questions[0] as ParsedAntigravityQuestion;
	const options: RuntimeAgentRaisedDecisionOption[] = isSingleQuestion
		? singleQuestion.options.map((option, index) => ({
				optionId: `option-${index}`,
				label: option.label,
				...(option.description ? { description: option.description } : {}),
				...(option.previewText ? { previewText: option.previewText } : {}),
			}))
		: [];
	const orderedQuestions: RuntimeAgentRaisedDecisionQuestion[] = questions.map((question, questionIndex) => ({
		decisionQuestionId: `question-${questionIndex}`,
		headerMarkdown: question.header,
		questionMarkdown: question.question,
		selectionMode: question.multiSelect ? "multiple" : "single",
		options: question.options.map((option, optionIndex) => ({
			optionId: `question-${questionIndex}-option-${optionIndex}`,
			label: option.label,
			...(option.description ? { description: option.description } : {}),
			...(option.previewText ? { previewText: option.previewText } : {}),
		})),
		allowsFreeformAnswer: true,
	}));
	return {
		...(nativeConversationSessionId ? { nativeConversationSessionId } : {}),
		decisionSourceId,
		questionMarkdown: renderAntigravityQuestionMarkdown(questions),
		options,
		// agy ask_question 始终提供 Other 自由输入入口。
		allowsFreeformAnswer: true,
		multiSelect: isSingleQuestion ? singleQuestion.multiSelect : false,
		orderedQuestions,
	};
}

const ANTIGRAVITY_STEP_METADATA_LINE_PATTERN = /^(Created At|Completed At|Duration):\s*(.*)$/u;
const ANTIGRAVITY_ANSWER_LINE_PATTERN = /^A(\d+):\s?(.*)$/u;
const ANTIGRAVITY_CANCELED_CONTENT_PATTERN = /\b(canceled|cancelled|aborted|interrupted)\b/iu;

function stripAntigravityGenericStepHeader(content: string): {
	bodyLines: string[];
	completedAtMs: number | null;
} {
	const lines = content.split(/\r?\n/u);
	let index = 0;
	let completedAtMs: number | null = null;
	while (index < lines.length) {
		const line = lines[index] ?? "";
		const match = ANTIGRAVITY_STEP_METADATA_LINE_PATTERN.exec(line);
		if (!match) break;
		if (match[1] === "Completed At") {
			const parsed = Date.parse((match[2] ?? "").trim());
			if (Number.isFinite(parsed) && parsed > 0) completedAtMs = parsed;
		}
		index += 1;
	}
	return {
		bodyLines: lines.slice(index),
		completedAtMs,
	};
}

function parseAntigravityNumberedAnswers(bodyLines: readonly string[], questionCount: number): Array<string | null> {
	const segments: Array<string[] | null> = Array.from({ length: questionCount }, () => null);
	let currentQuestionIndex = -1;
	for (const line of bodyLines) {
		const match = ANTIGRAVITY_ANSWER_LINE_PATTERN.exec(line);
		if (match) {
			const numberedIndex = Number.parseInt(match[1] ?? "", 10) - 1;
			if (
				Number.isInteger(numberedIndex) &&
				numberedIndex >= 0 &&
				numberedIndex < questionCount &&
				numberedIndex > currentQuestionIndex &&
				segments[numberedIndex] === null
			) {
				currentQuestionIndex = numberedIndex;
				segments[currentQuestionIndex] = [match[2] ?? ""];
				continue;
			}
		}
		if (currentQuestionIndex >= 0) {
			segments[currentQuestionIndex]?.push(line);
		}
	}
	return segments.map((lines) => {
		if (!lines) return null;
		const joined = lines.join("\n").trim();
		return joined.length > 0 ? joined : null;
	});
}

export interface ExtractedAntigravityUserQuestionResolution {
	resolution: RuntimeAgentRaisedUserQuestionResolvedInAgentTerminalPayload;
	resolvedAt: number | null;
}

/**
 * 从 Antigravity GENERIC 回答步骤提取 ask_question 结局。
 * 仅对终态（DONE / CANCELED / ERROR）返回结局；非终态（如 RUNNING）返回 null。
 */
export function extractAntigravityUserQuestionResolution(input: {
	payload: RuntimeAgentRaisedUserQuestionPayload;
	stepStatus: unknown;
	stepContent: unknown;
	fallbackResolvedAtMs?: number | null;
}): ExtractedAntigravityUserQuestionResolution | null {
	if (input.stepStatus !== "DONE" && input.stepStatus !== "CANCELED" && input.stepStatus !== "ERROR") {
		return null;
	}
	const fallbackResolvedAt =
		typeof input.fallbackResolvedAtMs === "number" &&
		Number.isFinite(input.fallbackResolvedAtMs) &&
		input.fallbackResolvedAtMs > 0
			? input.fallbackResolvedAtMs
			: null;
	const rawContent = typeof input.stepContent === "string" ? input.stepContent : "";
	const { bodyLines, completedAtMs } = stripAntigravityGenericStepHeader(rawContent);
	const resolvedAt = completedAtMs ?? fallbackResolvedAt;
	const baseIdentity = {
		decisionSourceId: input.payload.decisionSourceId,
		sourceAgentId: "antigravity" as const,
		...(input.payload.nativeConversationSessionId
			? { nativeConversationSessionId: input.payload.nativeConversationSessionId }
			: {}),
	};

	if (input.stepStatus === "CANCELED") {
		return {
			resolution: {
				...baseIdentity,
				resolutionKind: "interrupted_without_answer",
				answersForQuestions: [],
			},
			resolvedAt,
		};
	}

	if (input.stepStatus === "ERROR") {
		return {
			resolution: {
				...baseIdentity,
				resolutionKind: "failed_without_answer",
				answersForQuestions: [],
			},
			resolvedAt,
		};
	}

	const parsedAnswers = parseAntigravityNumberedAnswers(bodyLines, input.payload.orderedQuestions.length);
	const answersForQuestions: RuntimeAgentRaisedUserQuestionAgentTerminalAnswerForQuestion[] =
		input.payload.orderedQuestions.map((question, index) => ({
			questionText: question.questionMarkdown,
			answerText: parsedAnswers[index] ?? null,
			notesText: null,
		}));
	const hasAllAnswers = answersForQuestions.every((answer) => answer.answerText !== null);
	const hasAnyAnswer = answersForQuestions.some((answer) => answer.answerText !== null);
	const remainingBodyText = bodyLines.join("\n").trim();
	const resolutionKind = hasAllAnswers
		? "answered_in_agent_terminal"
		: hasAnyAnswer || remainingBodyText.length === 0 || ANTIGRAVITY_CANCELED_CONTENT_PATTERN.test(remainingBodyText)
			? "interrupted_without_answer"
			: "failed_without_answer";
	return {
		resolution: {
			...baseIdentity,
			resolutionKind,
			answersForQuestions,
		},
		resolvedAt,
	};
}
