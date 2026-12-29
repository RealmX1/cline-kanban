// 把一个会话里解析出的用户输入分类成原话记录。纯函数：解析由核心包做，看板的投递登记由宿主读好传进来。
// 原则是有正面证据才收：程序投递的、来历不明的不收，只计数。
import { splitKanbanWorkspacePreamble } from "deterministic-session-context-core/adapters";
import { legacyProgrammaticInjectionMarkerIn } from "deterministic-session-context-core/core";
import {
	buildUtteranceDedupKey,
	buildUtteranceId,
	sha256Hex,
	type UtteranceRecord,
	type UtteranceSpan,
	userWrittenWholeText,
} from "./utterance-index";

/** 分类规则的版本。规则变了就加一，收录器会把所有会话重看一遍。 */
export const UTTERANCE_CLASSIFIER_VERSION = 12;

export interface ParsedInputSegment {
	origin: "typed" | "pasted_content_block" | "unresolved_after_redaction";
	text: string;
}

/** 从转录里解析出的一条用户输入（已遮盖凭据、已去掉粘贴包装和工作区前言）。 */
export type ParsedUserInput =
	| {
			kind: "prompt";
			variant: "typed" | "plan_rejection_followup";
			sourceUnknown?: boolean;
			/** 固定计划文案，是否还有切换计划模式的原生证据。 */
			planApproval?: boolean | "check_parent";
			replacedByMessageId?: string;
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
			sourceUnknown?: boolean;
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
	voice?: boolean;
	voiceComposed?: boolean;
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
	/** 首条输入与同代卡题面整条相符。只用于这条，不能影响后来重复的话。 */
	firstInputMatchesTaskPrompt?: boolean;
	/** 不含运行时追加段的同代卡题面，用于区分题面内的引文。 */
	normalizedTaskPrompt?: string;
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
	"origin_unknown",
	"contains_quota_information",
	"empty",
] as const;
export type UtteranceExclusionReason = (typeof UTTERANCE_EXCLUSION_REASONS)[number];

export interface SessionClassificationResult {
	utterances: UtteranceRecord[];
	excludedCounts: Partial<Record<UtteranceExclusionReason, number>>;
	/** 来源暂不可查时，旧版可能把这些题面当作普通终端消息收录过。 */
	excludedStartupMessageIds: Set<string>;
}

// 很短的程序正文（如「继续」）只在整条消息就是它时才算对上，免得在用户的句子里误标。
const MINIMUM_PROGRAM_BODY_LENGTH_FOR_PARTIAL_MATCH = 12;
// 登记先于投递；排队最长 24 小时，留出余量。转录时间略早于登记时间的容差用于时钟和落盘顺序。
const DELIVERY_MAY_PRECEDE_MESSAGE_BY_MS = 48 * 60 * 60_000;
const DELIVERY_MAY_FOLLOW_MESSAGE_BY_MS = 5 * 60_000;

// 保留 task-conversation-session-service.ts 的历史投递格式，即便发送方以后更新也要认得旧转录。
const SESSION_REPORT_HEADER = /^\s*来自会话 [a-zA-Z0-9_-]+ 的 Agent 回报（程序化消息，不代表真人批准）：\r?\n\r?\n/u;
// 保留试用首发的历史格式。只能从同代卡片首条正文后识别，不按标题片段排除后续键入。
const trialSuffix =
	/\r?\n\r?\n## (?:全局 Agent 试用|助理试用)的现行要求\r?\n依据 D-[0-9a-z]{4}@[1-9]\d*\r?\n如与原题面冲突，按下列现行要求执行。原有权限和限制不变。\r?\n\r?\n(?=\S|\s+\S)/u;
// 原生转录可能保留旧版的模型修订。只在首发边界识别，不能按现版本重新生成历史正文。
const readinessSuffix =
	/(?:^|\r?\n\r?\n)## 启动前复核(?:修订|提示（程序追加）)\r?\n来源：开启复核 [a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}(?:，采集时间 |。)/iu;
// 参数启动只登记题面，延迟投递还可能登记 /plan 和 task-image-prompt.ts 生成的路径表。
const IMAGE_PROMPT_HEADER = /^\s*(?:\/plan\s+)?Attached reference images:\r?\n(?:\d+\. [^\r\n]+\r?\n)+\r?\nTask:\r?\n/u;

// 启动时 Antigravity 会在指导前提升用户的 /skill，计划模式还会自动加 /plan。
// 沿用共享包的拆分。null 表示普通输入，空串表示看见了工作区头但找不到题面。
function workspaceTaskBody(text: string): string | null {
	const start = text.trimStart().replace(/^(?:\/[a-z][\w:-]*\s+)+/u, "");
	if (!/^# Kanban Task Workspace(?:\s|$)/u.test(start)) return null;
	const split = splitKanbanWorkspacePreamble(start);
	return split.preamble ? split.taskBody : "";
}

// 旧转录可能早于投递登记。只认发送方生成的固定开头，不用正文里的“跟进”“继续”等词推断。
// 后台事件第二行允许自定义；交接、旧 RVF 跟进等已有共享标记，只检查消息开头。
function isKanbanProgramMessage(body: string): boolean {
	const firstLine = body.split("\n", 1)[0] ?? "";
	return (
		SESSION_REPORT_HEADER.test(body) ||
		legacyProgrammaticInjectionMarkerIn(firstLine) !== null ||
		/^【所属执行后台事件：[^\n]+】\n/u.test(body) ||
		body.startsWith("【Kanban 工作监控】以下是生成摘要时的情况") ||
		/^【改口通知 N-[a-f0-9]{10}】\n这是程序发的通知，不是用户亲手输入。/u.test(body) ||
		/^【跨实例消息｜来自 [^\n]+ 的 agent】\n/u.test(body) ||
		/^<kanban-(?:user-released-harness|restoration-deferred-harness)-notifications>\n/u.test(body) ||
		body.startsWith("请先核对这张卡已有的进展，按当前已确认的要求继续。不要重复已完成的工作。\n") ||
		body.startsWith("请先按上述路径读取冻结的提取上下文包（00-condensed-context.md）了解上游背景，") ||
		/^刚才(?:模型容量暂时不足|服务连接暂时中断)。请先核对上一步的真实执行结果，避免重复已完成的操作；/u.test(body)
	);
}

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

/**
 * 只在登记一侧枚举转录可能留下的正文。Claude 会吞掉 ESC，保留后面的颜色码（如 [31m），
 * 不能把整段 ANSI 序列删掉。以 /plan 等命令启动时，转录还可能省掉命令本身。
 * 保留原样供其他通道匹配，片段的起止位置始终按转录计。
 */
function deliveryBodyVariants(body: string): string[] {
	const variants = [body];
	// OSC 超链接等还包含 BEL。保留排版用的换行和制表符，不折叠一般空白。
	const withoutEsc = body.replaceAll("\u001b", "").trim();
	if (withoutEsc !== body) variants.push(withoutEsc);
	const withoutControls = withoutEsc.replace(/[^\P{Cc}\t\r\n]/gu, "").trim();
	if (withoutControls !== withoutEsc) variants.push(withoutControls);
	return variants.flatMap((variant) => {
		if (!variant) return [];
		const withoutHeader = variant.replace(IMAGE_PROMPT_HEADER, "");
		if (withoutHeader !== variant) return [variant, withoutHeader.trim()];
		const withoutCommand = variant.replace(/^\/[a-z][\w:-]*\s+/u, "");
		return withoutCommand && withoutCommand !== variant ? [variant, withoutCommand] : [variant];
	});
}

function wholeBodyForComparison(text: string): string {
	return text
		.trim()
		.replace(IMAGE_PROMPT_HEADER, "")
		.replace(/^\/plan\s+/u, "")
		.replace(/\r\n?/gu, "\n")
		.trim();
}

// 这两种界面草稿由 buildBugReportBody 和部署核对跟进表单自动拼装，点击提交不证明整篇是键入。
function isGeneratedTaskForm(body: string): boolean {
	return (
		(body.startsWith("## Bug 描述\n") && body.includes("\n\n### 环境信息（自动采集）\n- App 版本: ")) ||
		(body.startsWith("请根据以下来源背景和补充需求开展后续工作，先核查真实表现，不预设存在故障。\n\n## 来源\n") &&
			body.includes("\n\n## 选中的核对项（创建草稿时的快照）\n"))
	);
}

function hasReadinessSuffixAfter(body: string, variant: string) {
	return body.startsWith(`${variant}\n\n`) && body.slice(variant.length).search(readinessSuffix) === 0;
}

export function matchesTaskPrompt(input: ParsedUserInput, normalizedPrompt: string, createdAt: number): boolean {
	if (input.kind === "prompt" && (input.midTurn || input.variant !== "typed")) return false;
	// 迁入的旧对话可能早于这张卡。只排除确定早于建卡的历史，沿用登记时间的时钟容差。
	if (input.utteredAt && Date.parse(input.utteredAt) + DELIVERY_MAY_FOLLOW_MESSAGE_BY_MS < createdAt) return false;
	const text = input.kind === "prompt" ? input.text : input.wrapperText;
	if (!text) return false;
	const body = wholeBodyForComparison(workspaceTaskBody(text) ?? text);
	if (!body) return false;
	const suffix = body.search(trialSuffix);
	const variants = deliveryBodyVariants(normalizedPrompt);
	return variants.some(
		(variant) =>
			body === variant ||
			(suffix > 0 && body.slice(0, suffix) === variant) ||
			hasReadinessSuffixAfter(body, variant),
	);
}

/** 按整条正文索引别的会话的登记。 */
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
	for (const delivery of deliveries)
		for (const body of deliveryBodyVariants(delivery.normalizedBody.trim())) remember(body, delivery);
	return byBody;
}

function findDeliveryBodyInText(text: string, wholeBody: string, body: string): { start: number; end: number } | null {
	for (const variant of deliveryBodyVariants(body)) {
		if (variant === wholeBody) return { start: 0, end: text.length };
		const found = findBodyInText(text, variant);
		if (found) return found;
	}
	return null;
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
			return delivery.isComposedReviewComments || delivery.voiceComposed ? "pasted_or_composed" : "typed_via_kanban";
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
	const trimmed = wholeBodyForComparison(text);
	for (const delivery of context.deliveries) {
		if (!isWithinDeliveryWindow(utteredAt, delivery.registeredAt)) continue;
		if (!deliveryBodyVariants(delivery.normalizedBody).includes(trimmed)) continue;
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
	const excludedStartupMessageIds = new Set<string>();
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
		// 一条异步作答可能拆出多道题，它们来自转录的同一行。
		if (input.sourceUnknown) {
			exclude("origin_unknown");
			continue;
		}
		const matchesCard = context.firstInputMatchesTaskPrompt && input.startLine === inputs[0]?.startLine;
		if (input.kind === "option_answer" && matchesCard && !context.taskCreatedByHumanUser) {
			excludedStartupMessageIds.add(input.messageId);
			exclude("task_created_by_agent");
			continue;
		}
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
		const taskBody = workspaceTaskBody(text);
		const wholeBody = wholeBodyForComparison(text);
		const promptBody = taskBody === null ? wholeBody : wholeBodyForComparison(taskBody);
		if (input.declaredProgrammatic || isKanbanProgramMessage(promptBody)) {
			exclude("declared_programmatic");
			continue;
		}
		if (input.harnessExpanded) {
			exclude("harness_expanded_content");
			continue;
		}

		const ranges: ClassifiedRange[] = [];
		let taskStart = 0;
		if (taskBody !== null) {
			// 延迟投递会把整段指导登记为 session_startup，单凭这一点不能认定指导由建卡人键入。
			// 题面须与同代卡开场或独立登记的裸题面逐字相符。证据不足时连同前言一起排除。
			const registeredTask = context.deliveries.some(
				(delivery) =>
					delivery.messageType === "session_startup" &&
					isWithinDeliveryWindow(input.utteredAt, delivery.registeredAt) &&
					deliveryBodyVariants(delivery.normalizedBody).includes(promptBody),
			);
			if (!taskBody || (!matchesCard && !registeredTask)) {
				exclude("origin_unknown");
				continue;
			}
			taskStart = text.lastIndexOf(taskBody);
			ranges.push({ start: 0, end: taskStart, kind: "program_delivered" });
		}
		if (matchesCard)
			ranges.push({
				start: 0,
				end: text.length,
				kind: context.taskCreatedByHumanUser ? "typed_via_kanban" : "program_delivered",
			});
		let matchedDelivery: DeliveryRecordForClassification | null = null;
		let isStartup = !!matchesCard;
		for (const delivery of context.deliveries) {
			if (!isWithinDeliveryWindow(input.utteredAt, delivery.registeredAt)) continue;
			// 看板既可能登记完整启动消息，也可能只登记题面。题面里的命中必须按原文位置标记。
			const inTask = taskBody && findDeliveryBodyInText(taskBody, promptBody, delivery.normalizedBody);
			const found = inTask
				? { start: taskStart + inTask.start, end: taskStart + inTask.end }
				: findDeliveryBodyInText(text, wholeBody, delivery.normalizedBody);
			if (!found) continue;
			// 引用首发后的新要求仍属本轮。局部命中只排除所引区间，不能把整条当作首发。
			if (
				delivery.messageType === "session_startup" &&
				!matchesCard &&
				(found.start > taskStart ||
					(found.end < text.trimEnd().length &&
						(input !== inputs[0] || text.slice(found.end).search(readinessSuffix) !== 0)))
			) {
				ranges.push({ ...found, kind: "program_delivered" });
				continue;
			}
			const kind = rangeKindOfDelivery(delivery, context.taskCreatedByHumanUser);
			ranges.push({ ...found, kind });
			if (kind !== "program_delivered") matchedDelivery ??= delivery;
			if (delivery.messageType === "session_startup") isStartup = true;
		}
		// 空题面或仅含斜杠命令的旧启动，转录可能直接以程序段开头。
		if (
			promptBody.search(readinessSuffix) === 0 &&
			!matchesCard &&
			(isStartup ||
				(input === inputs[0] && (context.isKanbanSession ?? context.kanbanTask !== null) && !matchedDelivery))
		) {
			exclude("declared_programmatic");
			continue;
		}
		if (isStartup) {
			const trial = (taskBody ?? text).search(trialSuffix);
			if (trial >= 0) ranges.push({ start: taskStart + trial, end: text.length, kind: "program_delivered" });
			if (isGeneratedTaskForm(promptBody)) {
				exclude("declared_programmatic");
				continue;
			}
			const startup = taskBody ?? text;
			const plan = /^\s*\/plan\s+/u.exec(startup)?.[0];
			if (plan && !/^\/plan(?:\s|$)/u.test(context.normalizedTaskPrompt ?? "")) {
				ranges.push({ start: taskStart, end: taskStart + plan.length, kind: "program_delivered" });
			}
			const variants = context.normalizedTaskPrompt ? deliveryBodyVariants(context.normalizedTaskPrompt) : [];
			const original = variants.find(
				(variant) => promptBody === variant || hasReadinessSuffixAfter(promptBody, variant),
			);
			for (const match of startup.matchAll(new RegExp(readinessSuffix, "giu"))) {
				if (original && original !== wholeBodyForComparison(startup.slice(0, match.index))) continue;
				ranges.push({ start: taskStart + match.index, end: text.length, kind: "program_delivered" });
				break;
			}
		}
		// 跨会话只认整条消息副本。另一会话用了相同题面，不能据此否定本次独立登记的开场。
		const matchedOwnProgramDelivery = ranges.some(
			(range) => range.kind === "program_delivered" && range.end > taskStart,
		);
		for (const delivery of context.otherSessionDeliveriesByBody?.get(wholeBody) ?? []) {
			if (!mayBeCarriedOverCopy(input.utteredAt, context.sessionStartedAt ?? null, delivery)) continue;
			const kind = rangeKindOfOtherSessionDelivery(delivery);
			ranges.push({ start: 0, end: text.length, kind });
			if (kind !== "program_delivered") matchedDelivery ??= delivery;
		}
		const imageHeader = IMAGE_PROMPT_HEADER.exec(taskBody ?? text)?.[0];
		if (imageHeader && ranges.length)
			ranges.push({ start: 0, end: taskStart + imageHeader.length, kind: "program_delivered" });
		let offset = 0;
		for (const segment of input.segments ?? []) {
			if (segment.origin !== "typed")
				ranges.push({ start: offset, end: offset + segment.text.length, kind: "pasted_or_composed" });
			offset += segment.text.length;
		}

		const spans = resolveSpans(text, ranges);
		if (!hasTextOutside(text, spans, "program_delivered")) {
			if (isStartup && !context.taskCreatedByHumanUser) excludedStartupMessageIds.add(input.messageId);
			exclude(
				isStartup && !context.taskCreatedByHumanUser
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
			!matchesCard &&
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
		if (input.planApproval !== undefined && !matchedDelivery && !isStartup) {
			if (input.planApproval !== true || spans.length) {
				exclude("origin_unknown");
				continue;
			}
			utterances.push({
				...baseRecord(input, text),
				kind: "option_answer",
				selection: "plan_approval",
				channel: "terminal",
				spans: [],
				question: null,
			});
			continue;
		}
		const channel: UtteranceRecord["channel"] = isStartup
			? "kanban_task_creation"
			: matchedDelivery
				? matchedDelivery.messageType === "prompt_library"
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
			...(matchedDelivery?.voice && channel === "kanban_page_message" ? { inputMethod: "voice" as const } : {}),
			spans,
			question: null,
		});
	}
	if (context.agent === "claude") {
		const drafts = new Map(
			utterances
				.filter(
					(row) =>
						row.kind === "typed" &&
						(row.channel === "terminal" || row.channel === "kanban_page_message") &&
						!row.spans.some((span) => span.kind === "program_delivered"),
				)
				.map((row) => [row.messageId, row]),
		);
		for (const input of inputs) {
			if (input.kind !== "prompt" || !input.replacedByMessageId) continue;
			const previous = drafts.get(input.messageId);
			const replacement = drafts.get(input.replacedByMessageId);
			if (previous && replacement) previous.supersededBy = replacement.utteranceId;
		}
	}
	return { utterances, excludedCounts, excludedStartupMessageIds };
}
