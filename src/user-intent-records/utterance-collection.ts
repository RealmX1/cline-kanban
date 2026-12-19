// 把一个会话里解析出的用户输入分类成原话记录。纯函数：解析由核心包做，看板的投递登记由宿主读好传进来。
// 原则是有正面证据才收：程序投递的、来历不明的不收，只计数。
import {
	buildUtteranceDedupKey,
	buildUtteranceId,
	sha256Hex,
	type UtteranceRecord,
	type UtteranceSpan,
	userWrittenWholeText,
} from "./utterance-index";

/** 分类规则的版本。规则变了就加一，收录器会把所有会话重看一遍。 */
export const UTTERANCE_CLASSIFIER_VERSION = 5;

export interface ParsedInputSegment {
	origin: "typed" | "pasted_content_block" | "unresolved_after_redaction";
	text: string;
}

/** 从转录里解析出的一条用户输入（已遮盖凭据、已去掉粘贴包装和工作区前言）。 */
export type ParsedUserInput =
	| {
			kind: "prompt";
			variant: "typed" | "plan_rejection_followup";
			messageId: string;
			utteredAt: string | null;
			text: string;
			/** 没有粘贴块时为 null；有时各段拼接等于 text。 */
			segments: readonly ParsedInputSegment[] | null;
			/** agent 回合进行中发出的。 */
			midTurn: boolean;
			/** 消息自带「这是程序投递」的声明。 */
			declaredProgrammatic: boolean;
			/** 整条是 harness 替用户展开出来的内容（例如用户写了技能名，harness 另起一条消息放技能正文）。 */
			harnessExpanded: boolean;
			startLine: number;
	  }
	| {
			kind: "option_answer";
			messageId: string;
			utteredAt: string | null;
			question: { text: string; header: string | null; options: string[]; selected: string[]; note: string | null };
			/**
			 * 作答是包在一条用户消息里送进来的（Codex 的异步提问）时，那条消息的原文。
			 * 同样的包装谁都能发，所以要拿它去对投递登记；同步提问的作答没有这层，为 null 或不填。
			 */
			wrapperText?: string | null;
			/** 包在消息里的作答，同一份转录里找不找得到它回答的那次提问。同步提问恒为 true 或不填。 */
			questionCallFound?: boolean;
			startLine: number;
	  };

export const KANBAN_DELIVERY_MESSAGE_TYPES = [
	"human_message",
	"prompt_library",
	"programmatic_injection",
	"task_action",
	"session_startup",
	"user_decision_answer",
	"system_continuation",
	"unknown",
] as const;
export type KanbanDeliveryMessageType = (typeof KANBAN_DELIVERY_MESSAGE_TYPES)[number];

/** 看板投递登记里的一条（热文件和归档合并后），不看投递成败：登记成失败的消息也可能已经进了会话。 */
export interface DeliveryRecordForClassification {
	messageType: KanbanDeliveryMessageType;
	/** 人写的消息里，评审意见这一类是看板把代码和用户评论拼成的。 */
	isComposedReviewComments: boolean;
	/** 与原话做过同样处理的正文：去掉粘贴包装和工作区前言、遮盖凭据、去首尾空白。 */
	normalizedBody: string;
	registeredAt: string | null;
}

export interface SessionClassificationContext {
	device: string;
	agent: string;
	nativeSessionId: string;
	transcriptPath: string;
	kanbanTask: UtteranceRecord["kanbanTask"];
	/**
	 * 是不是看板起的会话。卡被删掉之后 `kanbanTask` 为空，但它仍是看板会话，
	 * 「早于投递登记、来历说不清的不收」照样适用。不填时按有没有所属卡判断。
	 */
	isKanbanSession?: boolean;
	deliveries: readonly DeliveryRecordForClassification[];
	/**
	 * 同一个项目里别的会话的投递登记，按整条正文索引。分叉出来的会话（侧会话、换过的主会话）带着来源会话的历史副本，
	 * 副本里的程序消息在本会话名下没有登记，要到这里才对得上。
	 */
	otherSessionDeliveriesByBody?: ReadonlyMap<string, readonly DeliveryRecordForClassification[]>;
	/** 这个会话自己开始的时间（它的首条消息登记的时间）。转录里早于它的消息只能是带过来的历史。不知道时为 null。 */
	sessionStartedAt?: string | null;
	/**
	 * 这个会话的首条消息是不是用户建卡时自己写的：建卡的是用户本人，且这是卡片建卡时的那个会话。
	 * 查不到、或者是后来另开的侧会话（首条消息可能是 agent 写的，分不清）时为 false。
	 */
	taskCreatedByHumanUser: boolean;
	/** 这个项目最早一条投递登记的时间。早于它的消息对不上登记不说明任何问题。没有登记时为 null。 */
	earliestDeliveryRegisteredAt: string | null;
	/** 这个 harness 的转录会不会把粘贴标出来（目前只有 Claude）。标不出来时，分不清键入和程序投递。 */
	harnessMarksPastedContent: boolean;
	/** 宿主对正文的检查（额度信息）；返回不收的原因，没问题返回 null。 */
	rejectUtteranceText: (text: string) => string | null;
	redactionPolicyVersion: string;
	collectedAt: string;
}

export const UTTERANCE_EXCLUSION_REASONS = [
	"declared_programmatic",
	"harness_expanded_content",
	"matched_program_delivery",
	"carried_over_from_other_session",
	"task_created_by_agent",
	"option_answer_without_question",
	"origin_unknown_before_delivery_registry",
	"contains_quota_information",
	"empty",
] as const;
export type UtteranceExclusionReason = (typeof UTTERANCE_EXCLUSION_REASONS)[number];

export interface SessionClassificationResult {
	utterances: UtteranceRecord[];
	excludedCounts: Partial<Record<UtteranceExclusionReason, number>>;
}

// 很短的程序正文（如「继续」）只在整条消息就是它时才算对上，免得在用户的句子里误标。
const MINIMUM_PROGRAM_BODY_LENGTH_FOR_PARTIAL_MATCH = 12;
// 登记先于投递；排队最长 24 小时，留出余量。转录时间略早于登记时间的容差用于时钟和落盘顺序。
const DELIVERY_MAY_PRECEDE_MESSAGE_BY_MS = 48 * 60 * 60_000;
const DELIVERY_MAY_FOLLOW_MESSAGE_BY_MS = 5 * 60_000;

type RangeKind = UtteranceSpan["kind"] | "typed_via_kanban";
interface ClassifiedRange {
	start: number;
	end: number;
	kind: RangeKind;
}

function isWithinDeliveryWindow(messageAt: string | null, registeredAt: string | null): boolean {
	if (!messageAt || !registeredAt) return true;
	const message = Date.parse(messageAt);
	const registered = Date.parse(registeredAt);
	if (Number.isNaN(message) || Number.isNaN(registered)) return true;
	return (
		registered <= message + DELIVERY_MAY_FOLLOW_MESSAGE_BY_MS &&
		registered >= message - DELIVERY_MAY_PRECEDE_MESSAGE_BY_MS
	);
}

/** 别的会话的登记正文，要多长才敢只凭「一字不差」认作带过来的副本。短的（如「继续」）用户自己也会打。 */
const MINIMUM_BODY_LENGTH_TO_TRUST_AS_CARRIED_OVER_COPY = 24;

/**
 * 这条消息是不是别的会话那次投递的副本。
 * - 早于本会话开始的消息只能是带过来的历史：登记时间对得上（与本会话自己的登记同样的容差）就算。
 * - 其余的要正文够长，并且那次登记不晚于这条消息。用户先说、编排方随后原样转发给别的会话时，
 *   登记在后，用户这句不是副本。
 */
function mayBeCarriedOverCopy(
	messageAt: string | null,
	sessionStartedAt: string | null,
	delivery: DeliveryRecordForClassification,
): boolean {
	const message = messageAt ? Date.parse(messageAt) : Number.NaN;
	const registered = delivery.registeredAt ? Date.parse(delivery.registeredAt) : Number.NaN;
	const started = sessionStartedAt ? Date.parse(sessionStartedAt) : Number.NaN;
	const timesKnown = !Number.isNaN(message) && !Number.isNaN(registered);
	if (!Number.isNaN(message) && !Number.isNaN(started) && message < started)
		return !timesKnown || registered <= message + DELIVERY_MAY_FOLLOW_MESSAGE_BY_MS;
	if (delivery.normalizedBody.length < MINIMUM_BODY_LENGTH_TO_TRUST_AS_CARRIED_OVER_COPY) return false;
	return !timesKnown || registered <= message;
}

/** 别的会话的开场消息在这里只是副本：算不算用户的话由那个会话自己定，这里不重复收。 */
function rangeKindOfOtherSessionDelivery(delivery: DeliveryRecordForClassification): RangeKind {
	return delivery.messageType === "session_startup" ? "program_delivered" : rangeKindOfDelivery(delivery, false);
}

/** 按整条正文索引别的会话的登记；以斜杠命令开头的正文，去掉命令后的样子也算一把钥匙。 */
export function indexOtherSessionDeliveriesByBody(
	deliveries: readonly DeliveryRecordForClassification[],
): Map<string, DeliveryRecordForClassification[]> {
	const byBody = new Map<string, DeliveryRecordForClassification[]>();
	const remember = (body: string, delivery: DeliveryRecordForClassification) => {
		if (!body) return;
		const bucket = byBody.get(body);
		if (bucket) bucket.push(delivery);
		else byBody.set(body, [delivery]);
	};
	for (const delivery of deliveries) {
		const body = delivery.normalizedBody.trim();
		remember(body, delivery);
		const withoutCommand = body.replace(LEADING_SLASH_COMMAND_PATTERN, "");
		if (withoutCommand.length !== body.length) remember(withoutCommand, delivery);
	}
	return byBody;
}

const LEADING_SLASH_COMMAND_PATTERN = /^\/[a-z][\w:-]*\s+/u;

/**
 * 登记的正文以斜杠命令开头时（例如以计划模式启动的 `/plan <正文>`），harness 会把命令吃掉，
 * 转录里只剩后面的正文。两种样子都要拿去比。
 */
function findDeliveryBodyInText(text: string, body: string): { start: number; end: number } | null {
	const found = findBodyInText(text, body);
	if (found) return found;
	const withoutCommand = body.replace(LEADING_SLASH_COMMAND_PATTERN, "");
	return withoutCommand.length === body.length ? null : findBodyInText(text, withoutCommand);
}

function findBodyInText(text: string, body: string): { start: number; end: number } | null {
	if (!body) return null;
	if (body.length < MINIMUM_PROGRAM_BODY_LENGTH_FOR_PARTIAL_MATCH) {
		if (text.trim() !== body) return null;
		const start = text.indexOf(body);
		return { start, end: start + body.length };
	}
	const start = text.indexOf(body);
	return start === -1 ? null : { start, end: start + body.length };
}

function rangeKindOfDelivery(delivery: DeliveryRecordForClassification, taskCreatedByHumanUser: boolean): RangeKind {
	switch (delivery.messageType) {
		case "human_message":
			return delivery.isComposedReviewComments ? "pasted_or_composed" : "typed_via_kanban";
		// 用户挑的提示词模板、用户在看板界面里作的选择：是用户的动作，但正文是程序拼的。
		case "prompt_library":
		case "user_decision_answer":
			return "pasted_or_composed";
		case "session_startup":
			return taskCreatedByHumanUser ? "typed_via_kanban" : "program_delivered";
		default:
			return "program_delivered";
	}
}

function isCovered(ranges: readonly ClassifiedRange[], kinds: readonly RangeKind[], index: number): boolean {
	return ranges.some((range) => kinds.includes(range.kind) && index >= range.start && index < range.end);
}

/** 把逐字符的归类压成不重叠的区间。优先级：程序投递 > 经看板送达的人写消息 > 粘贴或拼成。 */
function resolveSpans(text: string, ranges: readonly ClassifiedRange[]): UtteranceSpan[] {
	const spans: UtteranceSpan[] = [];
	let open: UtteranceSpan | null = null;
	for (let index = 0; index <= text.length; index += 1) {
		let kind: UtteranceSpan["kind"] | null = null;
		if (index < text.length) {
			if (isCovered(ranges, ["program_delivered"], index)) kind = "program_delivered";
			else if (isCovered(ranges, ["typed_via_kanban"], index)) kind = null;
			else if (isCovered(ranges, ["pasted_or_composed"], index)) kind = "pasted_or_composed";
		}
		if (open && open.kind !== kind) {
			open.end = index;
			spans.push(open);
			open = null;
		}
		if (!open && kind) open = { start: index, end: index, kind };
	}
	return spans;
}

function hasTextOutside(text: string, spans: readonly UtteranceSpan[], kind: UtteranceSpan["kind"]): boolean {
	for (let index = 0; index < text.length; index += 1) {
		if (!text[index]?.trim()) continue;
		if (!spans.some((span) => span.kind === kind && index >= span.start && index < span.end)) return true;
	}
	return false;
}

function isBeforeDeliveryRegistry(messageAt: string | null, earliestRegisteredAt: string | null): boolean {
	if (!earliestRegisteredAt) return true;
	if (!messageAt) return true;
	return Date.parse(messageAt) < Date.parse(earliestRegisteredAt);
}

/** 整条消息是不是程序投递的：对着本会话的登记，以及别的会话带过来的副本。 */
function isProgramDeliveredWholeMessage(
	text: string,
	utteredAt: string | null,
	context: SessionClassificationContext,
): boolean {
	const trimmed = text.trim();
	for (const delivery of context.deliveries) {
		if (!isWithinDeliveryWindow(utteredAt, delivery.registeredAt)) continue;
		if (delivery.normalizedBody !== trimmed) continue;
		if (rangeKindOfDelivery(delivery, context.taskCreatedByHumanUser) === "program_delivered") return true;
	}
	for (const delivery of context.otherSessionDeliveriesByBody?.get(trimmed) ?? []) {
		if (!mayBeCarriedOverCopy(utteredAt, context.sessionStartedAt ?? null, delivery)) continue;
		if (rangeKindOfOtherSessionDelivery(delivery) === "program_delivered") return true;
	}
	return false;
}

export function classifySessionUserInputs(
	inputs: readonly ParsedUserInput[],
	context: SessionClassificationContext,
): SessionClassificationResult {
	const utterances: UtteranceRecord[] = [];
	const excludedCounts: Partial<Record<UtteranceExclusionReason, number>> = {};
	const exclude = (reason: UtteranceExclusionReason) => {
		excludedCounts[reason] = (excludedCounts[reason] ?? 0) + 1;
	};
	const baseRecord = (input: ParsedUserInput, text: string) => {
		const textSha256 = sha256Hex(text);
		const identity = { agent: context.agent, nativeSessionId: context.nativeSessionId, messageId: input.messageId };
		return {
			v: 1 as const,
			recordType: "utterance" as const,
			utteranceId: buildUtteranceId(identity),
			device: context.device,
			...identity,
			dedupKey: buildUtteranceDedupKey({ ...identity, utteredAt: input.utteredAt, textSha256 }),
			utteredAt: input.utteredAt,
			text,
			textSha256,
			kanbanTask: context.kanbanTask,
			transcript: { path: context.transcriptPath, startLine: input.startLine },
			redactionPolicyVersion: context.redactionPolicyVersion,
			classifierVersion: UTTERANCE_CLASSIFIER_VERSION,
			collectedAt: context.collectedAt,
		};
	};

	for (const input of inputs) {
		if (input.kind === "option_answer") {
			// 用户亲自选的选项和附的备注。题面是 agent 写的，另存，不进正文。
			const text = [...input.question.selected, ...(input.question.note ? [input.question.note] : [])].join("\n");
			if (!text.trim()) {
				exclude("empty");
				continue;
			}
			if (input.questionCallFound === false) {
				// 只有包装、找不到对应的提问：同形的文字程序转发、历史材料里都可能出现，不能当用户选过。
				exclude("option_answer_without_question");
				continue;
			}
			if (input.wrapperText && isProgramDeliveredWholeMessage(input.wrapperText, input.utteredAt, context)) {
				exclude("matched_program_delivery");
				continue;
			}
			// 题头和没选的选项也要过：查询会把整道题带出来。
			const everythingShown = [
				input.question.text,
				input.question.header ?? "",
				...input.question.options,
				text,
			].join("\n");
			// 扫描器只查主题词附近的数字。长选项可能把答案挤出范围，逐个与题面和题头配对。
			const responses = [...input.question.options, ...input.question.selected, input.question.note ?? ""];
			const questionParts = [input.question.text, input.question.header ?? ""].filter(Boolean);
			if (
				context.rejectUtteranceText(everythingShown) ||
				context.rejectUtteranceText(everythingShown.replace(/[\r\n]+/gu, " ")) ||
				questionParts.some((part) =>
					responses.some((answer) => context.rejectUtteranceText(`${part} ${answer}`.replace(/[\r\n]+/gu, " "))),
				)
			) {
				exclude("contains_quota_information");
				continue;
			}
			utterances.push({
				...baseRecord(input, text),
				kind: "option_answer",
				channel: "structured_question",
				spans: [],
				question: input.question,
			});
			continue;
		}

		const text = input.text;
		if (!text.trim()) {
			exclude("empty");
			continue;
		}
		if (input.declaredProgrammatic) {
			exclude("declared_programmatic");
			continue;
		}
		if (input.harnessExpanded) {
			exclude("harness_expanded_content");
			continue;
		}

		const ranges: ClassifiedRange[] = [];
		let matchedDelivery: DeliveryRecordForClassification | null = null;
		let matchedHumanStartupByAgent = false;
		for (const delivery of context.deliveries) {
			if (!isWithinDeliveryWindow(input.utteredAt, delivery.registeredAt)) continue;
			const found = findDeliveryBodyInText(text, delivery.normalizedBody);
			if (!found) continue;
			const kind = rangeKindOfDelivery(delivery, context.taskCreatedByHumanUser);
			ranges.push({ ...found, kind });
			if (kind !== "program_delivered") matchedDelivery ??= delivery;
			if (delivery.messageType === "session_startup" && !context.taskCreatedByHumanUser)
				matchedHumanStartupByAgent = true;
		}
		const matchedOwnProgramDelivery = ranges.some((range) => range.kind === "program_delivered");
		for (const delivery of context.otherSessionDeliveriesByBody?.get(text.trim()) ?? []) {
			if (!mayBeCarriedOverCopy(input.utteredAt, context.sessionStartedAt ?? null, delivery)) continue;
			const kind = rangeKindOfOtherSessionDelivery(delivery);
			ranges.push({ start: 0, end: text.length, kind });
			if (kind !== "program_delivered") matchedDelivery ??= delivery;
		}
		let offset = 0;
		for (const segment of input.segments ?? []) {
			if (segment.origin !== "typed")
				ranges.push({ start: offset, end: offset + segment.text.length, kind: "pasted_or_composed" });
			offset += segment.text.length;
		}

		const spans = resolveSpans(text, ranges);
		if (!hasTextOutside(text, spans, "program_delivered")) {
			exclude(
				matchedHumanStartupByAgent
					? "task_created_by_agent"
					: matchedOwnProgramDelivery
						? "matched_program_delivery"
						: "carried_over_from_other_session",
			);
			continue;
		}
		// 没对上任何登记时，要有别的正面证据才算用户的：
		// 会标粘贴的 harness 里，键入的部分本身就是证据；整条都是粘贴块、或 harness 根本标不出粘贴的，
		// 只有落在投递登记覆盖的时间里才收（那时程序投递都有登记可对）。
		const everythingIsUnattributedPaste =
			!matchedDelivery &&
			(context.harnessMarksPastedContent ? !hasTextOutside(text, spans, "pasted_or_composed") : true);
		if (
			(context.isKanbanSession ?? context.kanbanTask !== null) &&
			everythingIsUnattributedPaste &&
			isBeforeDeliveryRegistry(input.utteredAt, context.earliestDeliveryRegisteredAt)
		) {
			exclude("origin_unknown_before_delivery_registry");
			continue;
		}
		// 去掉程序片段后形成的整句也能当引文，必须按最终文字再查一次。
		if (
			context.rejectUtteranceText(text) ||
			(spans.some((span) => span.kind === "program_delivered") &&
				context.rejectUtteranceText(userWrittenWholeText({ text, spans })))
		) {
			exclude("contains_quota_information");
			continue;
		}
		const channel: UtteranceRecord["channel"] = matchedDelivery
			? matchedDelivery.messageType === "session_startup"
				? "kanban_task_creation"
				: matchedDelivery.messageType === "prompt_library"
					? "kanban_prompt_library"
					: matchedDelivery.isComposedReviewComments
						? "kanban_review_comments"
						: "kanban_page_message"
			: input.midTurn
				? "terminal_mid_turn"
				: "terminal";
		utterances.push({
			...baseRecord(input, text),
			kind: input.variant === "plan_rejection_followup" ? "plan_rejection_followup" : "typed",
			channel,
			spans,
			question: null,
		});
	}
	return { utterances, excludedCounts };
}
