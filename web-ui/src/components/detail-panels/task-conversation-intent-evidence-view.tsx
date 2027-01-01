import { coalesceDecisionAndPlanMessages } from "@runtime-agent-conversation-timeline-grouping";
import { ArrowUpRight, Bot, CheckCircle2, Filter, Info, ShieldAlert, Sparkles, UserCheck } from "lucide-react";
import { useMemo, useState } from "react";
import { authorLabels, inputAuthor, type MessageAuthor } from "@/components/message-origin";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskChatMessageIntentChannel,
	RuntimeTaskChatMessageIntentEvidenceSignal,
} from "@/runtime/types";

export type IntentEvidenceFilterMode = "all" | "human_high" | "decisions_and_plans";

export interface ResolvedIntentEvidenceEntry {
	author?: MessageAuthor;
	signalId: string;
	messageId: string;
	createdAt: number;
	channel: RuntimeTaskChatMessageIntentChannel;
	channelConfidence: RuntimeTaskChatMessageIntentEvidenceSignal["channelConfidence"];
	isAgentAuthoredChannel: boolean;
	isPureAcknowledgement: boolean;
	isRecommendedForRemovalByDefault: boolean;
	textPreview: string;
	sourceLocator?: string | null;
	noiseFlagCount: number;
	isFallbackDerived: boolean;
}

export interface ExtractedIntentEvidenceResult {
	entries: ResolvedIntentEvidenceEntry[];
	isFallbackDerived: boolean;
	hasAnyStructuredSignals: boolean;
}

const CHANNEL_LABELS: Record<RuntimeTaskChatMessageIntentChannel, string> = {
	typed_user_prompt: "用户直接输入",
	structured_question_selected_option: "结构化问答选择",
	structured_question_free_text_note: "问答自由备注",
	plan_rejection_followup_instruction: "计划驳回后纠偏",
	plan_acceptance_sidelong_endorsement: "采纳计划背书",
	tool_use_rejection: "拒绝工具调用",
	agent_posed_decision_question_with_options: "Agent 提问选项",
	plan_rejection_repudiated_plan_body: "被驳回计划正文",
	user_maintained_agent_instruction_file_section: "用户维护指令片段",
	agent_proposed_plan_body_without_recorded_user_verdict: "待裁决提议计划",
	programmatic_prompt_injection_declared_by_delivery_layer: "程序化注入提示",
};

const DECISION_AND_PLAN_CHANNELS = new Set<RuntimeTaskChatMessageIntentChannel>([
	"structured_question_selected_option",
	"structured_question_free_text_note",
	"plan_rejection_followup_instruction",
	"plan_acceptance_sidelong_endorsement",
	"tool_use_rejection",
	"agent_posed_decision_question_with_options",
	"plan_rejection_repudiated_plan_body",
	"agent_proposed_plan_body_without_recorded_user_verdict",
]);

const PURE_ACK_PATTERN =
	/^(?:ok|okay|sure|yes|yep|yeah|yup|go|go ahead|lgtm|proceed|continue|sounds good|good|great|thanks|thank you|thx|好的?|行|可以|可|确认|同意|继续|开始|没问题|就这样|收到|嗯|哦)[!！。.,，\s]*$/i;

function truncatePreview(text: string, maxLength = 360): string {
	const compact = text.trim();
	if (compact.length <= maxLength) {
		return compact;
	}
	return `${compact.slice(0, maxLength).trimEnd()}…`;
}

function formatSignalTime(epochMs: number): string {
	if (!Number.isFinite(epochMs) || epochMs <= 0) {
		return "";
	}
	const date = new Date(epochMs);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function hasRecommendedRemovalNoiseFlag(
	signalFlags: RuntimeTaskChatMessageIntentEvidenceSignal["noiseFlags"],
	messageFlags: NonNullable<RuntimeTaskChatMessage["meta"]>["noiseFlags"],
): boolean {
	return Boolean(
		signalFlags?.some((flag) => flag.recommendedForRemovalByDefault) ||
			messageFlags?.some((flag) => flag.recommendedForRemovalByDefault),
	);
}

// 整条消息仍显示为混合来源。只有服务端已按真人区间独立生成的意图预览才可进入高置信视图。
function isHumanSegmentSignal(message: RuntimeTaskChatMessage, signal: RuntimeTaskChatMessageIntentEvidenceSignal) {
	const origin = message.meta?.provenance;
	const preview = signal.textPreview?.trim();
	if (message.role !== "user" || origin?.author !== "mixed" || signal.channel !== "typed_user_prompt" || !preview)
		return false;
	const humanText = origin.segments
		?.filter(
			(part) =>
				part.author === "human" && part.start >= 0 && part.end > part.start && part.end <= message.content.length,
		)
		.map((part) => message.content.slice(part.start, part.end))
		.join("\n\n");
	return !!humanText?.trimStart().replace(/\r\n?/gu, "\n").startsWith(preview.replace(/\r\n?/gu, "\n"));
}

function appendDecisionFallbackEntries(
	message: RuntimeTaskChatMessage,
	target: ResolvedIntentEvidenceEntry[],
	seenSignalIds: Set<string>,
	existingChannels: ReadonlySet<RuntimeTaskChatMessageIntentChannel>,
	createdAtOverride?: number,
): boolean {
	const decision = message.meta?.structuredDecisionDisplay;
	if (!decision) {
		return false;
	}
	const entryCreatedAt = createdAtOverride ?? message.createdAt;
	let added = false;
	const pushEntry = (entry: ResolvedIntentEvidenceEntry) => {
		if (seenSignalIds.has(entry.signalId)) {
			return;
		}
		seenSignalIds.add(entry.signalId);
		target.push(entry);
		added = true;
	};

	const hasSelectedSignal = existingChannels.has("structured_question_selected_option");
	const hasNoteSignal = existingChannels.has("structured_question_free_text_note");
	const hasRejectionSignal = existingChannels.has("tool_use_rejection");

	for (const question of decision.questions) {
		if (!hasSelectedSignal && question.selectedOptionLabels.length > 0) {
			pushEntry({
				signalId: `fallback:${message.id}:decision:${question.id}`,
				messageId: message.id,
				createdAt: entryCreatedAt,
				channel: "structured_question_selected_option",
				channelConfidence: "high",
				isAgentAuthoredChannel: false,
				isPureAcknowledgement: false,
				isRecommendedForRemovalByDefault: false,
				textPreview: truncatePreview(`${question.questionText} → ${question.selectedOptionLabels.join(" / ")}`),
				noiseFlagCount: 0,
				isFallbackDerived: true,
			});
		}
		if (!hasNoteSignal && question.freeTextNote?.trim()) {
			pushEntry({
				signalId: `fallback:${message.id}:note:${question.id}`,
				messageId: message.id,
				createdAt: entryCreatedAt,
				channel: "structured_question_free_text_note",
				channelConfidence: "high",
				isAgentAuthoredChannel: false,
				isPureAcknowledgement: false,
				isRecommendedForRemovalByDefault: false,
				textPreview: truncatePreview(question.freeTextNote),
				noiseFlagCount: 0,
				isFallbackDerived: true,
			});
		}
	}

	if (decision.resolutionState === "user_rejected_without_answering" && !hasRejectionSignal) {
		const rawAnswerFallback = decision.questions
			.map((q) => q.rawAnswerText?.trim() || "")
			.filter(Boolean)
			.join("；");
		const rejectionText =
			decision.followupPromptExcerpt?.trim() ||
			rawAnswerFallback ||
			`用户拒绝回答 ${decision.decisionToolName} 提问`;
		pushEntry({
			signalId: `fallback:${message.id}:decision:rejected`,
			messageId: message.id,
			createdAt: entryCreatedAt,
			channel: "tool_use_rejection",
			channelConfidence: "high",
			isAgentAuthoredChannel: false,
			isPureAcknowledgement: false,
			isRecommendedForRemovalByDefault: false,
			textPreview: truncatePreview(rejectionText),
			noiseFlagCount: 0,
			isFallbackDerived: true,
		});
	}

	return added;
}

function appendPlanFallbackEntries(
	message: RuntimeTaskChatMessage,
	target: ResolvedIntentEvidenceEntry[],
	seenSignalIds: Set<string>,
	existingChannels: ReadonlySet<RuntimeTaskChatMessageIntentChannel>,
	createdAtOverride?: number,
): boolean {
	const plan = message.meta?.planLifecycle;
	if (!plan) {
		return false;
	}
	const entryCreatedAt = createdAtOverride ?? message.createdAt;
	let added = false;
	const pushEntry = (entry: ResolvedIntentEvidenceEntry) => {
		if (seenSignalIds.has(entry.signalId)) {
			return;
		}
		seenSignalIds.add(entry.signalId);
		target.push(entry);
		added = true;
	};

	if (plan.stage === "rejected" || plan.stage === "rejected_followup") {
		const followup = plan.followupInstructionText?.trim();
		if (followup && !existingChannels.has("plan_rejection_followup_instruction")) {
			pushEntry({
				signalId: `fallback:${message.id}:plan:rejected_followup`,
				messageId: message.id,
				createdAt: entryCreatedAt,
				channel: "plan_rejection_followup_instruction",
				channelConfidence: "high",
				isAgentAuthoredChannel: false,
				isPureAcknowledgement: false,
				isRecommendedForRemovalByDefault: false,
				textPreview: truncatePreview(followup),
				noiseFlagCount: 0,
				isFallbackDerived: true,
			});
		}
		const repudiatedPlanBody = plan.planText?.trim();
		if (
			(repudiatedPlanBody || !followup) &&
			!existingChannels.has("plan_rejection_repudiated_plan_body") &&
			!existingChannels.has("plan_rejection_followup_instruction")
		) {
			pushEntry({
				signalId: `fallback:${message.id}:plan:repudiated_body`,
				messageId: message.id,
				createdAt: message.createdAt,
				channel: "plan_rejection_repudiated_plan_body",
				channelConfidence: repudiatedPlanBody ? "medium" : "low",
				isAgentAuthoredChannel: true,
				isPureAcknowledgement: false,
				isRecommendedForRemovalByDefault: false,
				textPreview: truncatePreview(repudiatedPlanBody || CHANNEL_LABELS.plan_rejection_repudiated_plan_body),
				noiseFlagCount: 0,
				isFallbackDerived: true,
			});
		}
		return added;
	}

	if (plan.stage === "approved") {
		if (!existingChannels.has("plan_acceptance_sidelong_endorsement")) {
			const preview = plan.approvalEvidence?.trim() || plan.planText?.trim() || message.content.trim();
			pushEntry({
				signalId: `fallback:${message.id}:plan:approved`,
				messageId: message.id,
				createdAt: entryCreatedAt,
				channel: "plan_acceptance_sidelong_endorsement",
				channelConfidence: "medium",
				isAgentAuthoredChannel: false,
				isPureAcknowledgement: false,
				isRecommendedForRemovalByDefault: false,
				textPreview: truncatePreview(preview || CHANNEL_LABELS.plan_acceptance_sidelong_endorsement),
				noiseFlagCount: 0,
				isFallbackDerived: true,
			});
		}
		return added;
	}

	if (!existingChannels.has("agent_proposed_plan_body_without_recorded_user_verdict")) {
		const proposedPreview = plan.planText?.trim() || message.content.trim();
		pushEntry({
			signalId: `fallback:${message.id}:plan:${plan.stage}`,
			messageId: message.id,
			createdAt: message.createdAt,
			channel: "agent_proposed_plan_body_without_recorded_user_verdict",
			channelConfidence: "low",
			isAgentAuthoredChannel: true,
			isPureAcknowledgement: false,
			isRecommendedForRemovalByDefault: false,
			textPreview: truncatePreview(
				proposedPreview || CHANNEL_LABELS.agent_proposed_plan_body_without_recorded_user_verdict,
			),
			noiseFlagCount: 0,
			isFallbackDerived: true,
		});
	}
	return added;
}

function appendFallbackEntriesForMessage(
	message: RuntimeTaskChatMessage,
	target: ResolvedIntentEvidenceEntry[],
	seenSignalIds: Set<string>,
	resolutionCreatedAtOverride?: number,
): boolean {
	const meta = message.meta;
	const messageNoiseRemoval = hasRecommendedRemovalNoiseFlag(undefined, meta?.noiseFlags);
	const messageNoiseCount = meta?.noiseFlags?.length ?? 0;
	const emptyChannels = new Set<RuntimeTaskChatMessageIntentChannel>();
	let added = false;

	if (meta?.structuredDecisionDisplay) {
		return appendDecisionFallbackEntries(message, target, seenSignalIds, emptyChannels, resolutionCreatedAtOverride);
	}

	if (meta?.planLifecycle) {
		return appendPlanFallbackEntries(message, target, seenSignalIds, emptyChannels, resolutionCreatedAtOverride);
	}

	const pushEntry = (entry: ResolvedIntentEvidenceEntry) => {
		if (seenSignalIds.has(entry.signalId)) {
			return;
		}
		seenSignalIds.add(entry.signalId);
		target.push(entry);
		added = true;
	};

	if (meta?.toolRejection) {
		const rejection = meta.toolRejection;
		pushEntry({
			signalId: `fallback:${message.id}:tool-rejection`,
			messageId: message.id,
			createdAt: message.createdAt,
			channel: "tool_use_rejection",
			channelConfidence: "high",
			isAgentAuthoredChannel: false,
			isPureAcknowledgement: false,
			isRecommendedForRemovalByDefault: false,
			textPreview: truncatePreview(
				rejection.reasonText?.trim() ||
					`拒绝工具 ${rejection.toolName ?? "调用"}${rejection.toolInputSummary ? `：${rejection.toolInputSummary}` : ""}`,
			),
			noiseFlagCount: 0,
			isFallbackDerived: true,
		});
		return added;
	}

	if (message.role === "user") {
		const content = message.content.trim();
		if (!content) {
			return false;
		}
		const author = inputAuthor(message);
		const isProgrammatic = author === "programmatic" || author === "agent";
		pushEntry({
			author,
			signalId: `fallback:${message.id}:user`,
			messageId: message.id,
			createdAt: message.createdAt,
			channel: isProgrammatic ? "programmatic_prompt_injection_declared_by_delivery_layer" : "typed_user_prompt",
			channelConfidence: author === "human" ? "high" : "low",
			isAgentAuthoredChannel: false,
			isPureAcknowledgement: !isProgrammatic && PURE_ACK_PATTERN.test(content),
			isRecommendedForRemovalByDefault: isProgrammatic || messageNoiseRemoval,
			textPreview: truncatePreview(content),
			noiseFlagCount: messageNoiseCount,
			isFallbackDerived: true,
		});
		return added;
	}

	return false;
}

export function extractIntentEvidenceEntries(
	messages: readonly RuntimeTaskChatMessage[],
): ExtractedIntentEvidenceResult {
	// 先从原始顺序索引每条结构化信号与跨页回答/裁决的原始时间与序号，避免跨页合并（如 10:00 提议 + 10:30 批准）
	// 把较晚的用户批准/答复倒置到中间用户指令之前，同时保留合并后卡片 ID 以便精确跳转定位。
	const rawSignalChronology = new Map<string, { createdAt: number; orderIndex: number }>();
	const rawMergedSignalChronology = new Map<string, { createdAt: number; orderIndex: number }>();
	const rawMessageOrderById = new Map<string, number>();
	const rawResolutionChronologyByToolCallId = new Map<string, { createdAt: number; orderIndex: number }>();
	let nextChronologyIndex = 0;
	for (const rawMessage of messages) {
		const msgOrder = nextChronologyIndex;
		rawMessageOrderById.set(rawMessage.id, msgOrder);
		nextChronologyIndex += 1;
		const decision = rawMessage.meta?.structuredDecisionDisplay;
		if (decision?.toolCallId && decision.pairingRole === "answer_only") {
			rawResolutionChronologyByToolCallId.set(decision.toolCallId, {
				createdAt: rawMessage.createdAt,
				orderIndex: msgOrder,
			});
		}
		const plan = rawMessage.meta?.planLifecycle;
		if (
			plan?.toolCallId &&
			(plan.stage === "approved" || plan.stage === "rejected" || plan.stage === "rejected_followup")
		) {
			rawResolutionChronologyByToolCallId.set(plan.toolCallId, {
				createdAt: rawMessage.createdAt,
				orderIndex: msgOrder,
			});
		}
		const rawToolCallId = decision?.toolCallId ?? plan?.toolCallId ?? rawMessage.meta?.toolCallId ?? null;
		const rawSignals = rawMessage.meta?.intentEvidenceSignals;
		if (Array.isArray(rawSignals)) {
			for (const signal of rawSignals) {
				const chronology = {
					createdAt: rawMessage.createdAt,
					orderIndex: nextChronologyIndex,
				};
				if (!rawSignalChronology.has(signal.signalId)) {
					rawSignalChronology.set(signal.signalId, chronology);
				}
				if (rawToolCallId) {
					const mergedLookupKey = JSON.stringify([rawToolCallId, signal.channel, signal.textPreview ?? ""]);
					if (!rawMergedSignalChronology.has(mergedLookupKey)) {
						rawMergedSignalChronology.set(mergedLookupKey, chronology);
					}
				}
				nextChronologyIndex += 1;
			}
		}
	}

	// 与时间线保持同一份跨页合并与纠错视图，避免已合并问答卡 ID 漂移或普通工具结果误判残留。
	const coalescedMessages = coalesceDecisionAndPlanMessages(messages);
	const orderedEntries: Array<{ entry: ResolvedIntentEvidenceEntry; orderIndex: number }> = [];
	const seenSignalIds = new Set<string>();
	let hasAnyStructuredSignals = false;
	let hasFallbackDerivedEntries = false;

	for (const message of coalescedMessages) {
		const baseOrderIndex = rawMessageOrderById.get(message.id) ?? nextChronologyIndex++;
		const toolCallId =
			message.meta?.structuredDecisionDisplay?.toolCallId ??
			message.meta?.planLifecycle?.toolCallId ??
			message.meta?.toolCallId ??
			null;
		const resolutionMeta = toolCallId ? rawResolutionChronologyByToolCallId.get(toolCallId) : undefined;
		const signals = message.meta?.intentEvidenceSignals;
		if (Array.isArray(signals)) {
			if (signals.length > 0) {
				hasAnyStructuredSignals = true;
			}
			const existingChannels = new Set<RuntimeTaskChatMessageIntentChannel>();
			for (const signal of signals) {
				existingChannels.add(signal.channel);
				if (seenSignalIds.has(signal.signalId)) {
					continue;
				}
				seenSignalIds.add(signal.signalId);
				const preview =
					signal.textPreview?.trim() || message.meta?.contentSummary?.trim() || message.content.trim();
				const humanSegment = isHumanSegmentSignal(message, signal);
				const messageFlags = humanSegment ? undefined : message.meta?.noiseFlags;
				const isRecommendedForRemovalByDefault =
					signal.channel === "programmatic_prompt_injection_declared_by_delivery_layer" ||
					hasRecommendedRemovalNoiseFlag(signal.noiseFlags, messageFlags);
				const mergedLookupKey = toolCallId
					? JSON.stringify([toolCallId, signal.channel, signal.textPreview ?? ""])
					: null;
				const isResolutionSignal =
					signal.channel === "plan_acceptance_sidelong_endorsement" ||
					signal.channel === "plan_rejection_followup_instruction" ||
					signal.channel === "structured_question_selected_option" ||
					signal.channel === "structured_question_free_text_note" ||
					signal.channel === "tool_use_rejection";
				const author =
					message.role === "user" &&
					(signal.channel === "typed_user_prompt" ||
						signal.channel === "programmatic_prompt_injection_declared_by_delivery_layer")
						? humanSegment
							? "human"
							: inputAuthor(message)
						: undefined;
				const rawMeta =
					rawSignalChronology.get(signal.signalId) ??
					(mergedLookupKey ? rawMergedSignalChronology.get(mergedLookupKey) : undefined) ??
					(isResolutionSignal ? resolutionMeta : undefined);
				orderedEntries.push({
					orderIndex: rawMeta?.orderIndex ?? baseOrderIndex,
					entry: {
						signalId: signal.signalId,
						messageId: message.id,
						author,
						createdAt: rawMeta?.createdAt ?? message.createdAt,
						channel: signal.channel,
						channelConfidence: author && author !== "human" ? "low" : signal.channelConfidence,
						isAgentAuthoredChannel: signal.isAgentAuthoredChannel,
						isPureAcknowledgement: signal.isPureAcknowledgement,
						isRecommendedForRemovalByDefault,
						textPreview: truncatePreview(preview || CHANNEL_LABELS[signal.channel]),
						sourceLocator: signal.sourceLocator ?? null,
						noiseFlagCount: signal.noiseFlags?.length ?? messageFlags?.length ?? 0,
						isFallbackDerived: false,
					},
				});
			}

			// 跨页新旧混用补齐：例如新格式提问带 agent 信号，但较晚的旧格式回答/拒答/计划裁决未带结构化信号；
			// 合并到同一张卡后，仍需把缺失的人类回答/拒答/裁决线索从合并字段补齐出来。
			const supplemented: ResolvedIntentEvidenceEntry[] = [];
			if (
				message.meta?.structuredDecisionDisplay &&
				appendDecisionFallbackEntries(
					message,
					supplemented,
					seenSignalIds,
					existingChannels,
					resolutionMeta?.createdAt,
				)
			) {
				hasFallbackDerivedEntries = true;
			}
			if (
				message.meta?.planLifecycle &&
				appendPlanFallbackEntries(message, supplemented, seenSignalIds, existingChannels, resolutionMeta?.createdAt)
			) {
				hasFallbackDerivedEntries = true;
			}
			for (const extra of supplemented) {
				orderedEntries.push({
					orderIndex: resolutionMeta?.orderIndex ?? baseOrderIndex + 0.5,
					entry: extra,
				});
			}
			continue;
		}

		// 逐条按需降级：新旧缓存/跨页混用时，仅对缺失结构化信号的旧记录补齐基础意图线索，不整批丢弃旧指令。
		const fallbackBucket: ResolvedIntentEvidenceEntry[] = [];
		if (appendFallbackEntriesForMessage(message, fallbackBucket, seenSignalIds, resolutionMeta?.createdAt)) {
			hasFallbackDerivedEntries = true;
			for (const item of fallbackBucket) {
				orderedEntries.push({
					orderIndex: item.isAgentAuthoredChannel || !resolutionMeta ? baseOrderIndex : resolutionMeta.orderIndex,
					entry: item,
				});
			}
		}
	}

	orderedEntries.sort((left, right) => left.orderIndex - right.orderIndex);

	return {
		entries: orderedEntries.map((item) => item.entry),
		isFallbackDerived: hasFallbackDerivedEntries,
		hasAnyStructuredSignals,
	};
}

export function filterIntentEvidenceEntries(
	entries: readonly ResolvedIntentEvidenceEntry[],
	filterMode: IntentEvidenceFilterMode,
	hidePureAcknowledgements: boolean,
): { visibleEntries: ResolvedIntentEvidenceEntry[]; hiddenAcknowledgementCount: number } {
	let hiddenAcknowledgementCount = 0;
	const visibleEntries: ResolvedIntentEvidenceEntry[] = [];

	for (const entry of entries) {
		if (filterMode === "human_high") {
			if (
				entry.isAgentAuthoredChannel ||
				(entry.author && entry.author !== "human") ||
				entry.channel === "programmatic_prompt_injection_declared_by_delivery_layer" ||
				entry.channel === "plan_acceptance_sidelong_endorsement" ||
				entry.isRecommendedForRemovalByDefault ||
				entry.channelConfidence !== "high"
			) {
				continue;
			}
		} else if (filterMode === "decisions_and_plans") {
			if (!DECISION_AND_PLAN_CHANNELS.has(entry.channel)) {
				continue;
			}
		}

		if (hidePureAcknowledgements && entry.isPureAcknowledgement) {
			hiddenAcknowledgementCount += 1;
			continue;
		}

		visibleEntries.push(entry);
	}

	return { visibleEntries, hiddenAcknowledgementCount };
}

function renderConfidenceBadge(confidence: ResolvedIntentEvidenceEntry["channelConfidence"]) {
	if (confidence === "high") {
		return (
			<span className="rounded bg-status-green/15 px-1.5 py-0.5 text-[10px] font-medium text-status-green">
				高置信
			</span>
		);
	}
	if (confidence === "medium") {
		return (
			<span className="rounded bg-status-orange/15 px-1.5 py-0.5 text-[10px] font-medium text-status-orange">
				中置信
			</span>
		);
	}
	return <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] font-medium text-text-tertiary">低置信</span>;
}

function renderAuthorshipBadge(entry: ResolvedIntentEvidenceEntry, agentId?: string | null) {
	if (entry.author && entry.author !== "human" && entry.author !== "programmatic") {
		return (
			<span data-intent-authorship={entry.author} className="text-xs text-text-secondary">
				{authorLabels[entry.author]}
			</span>
		);
	}
	if (
		entry.channel === "programmatic_prompt_injection_declared_by_delivery_layer" ||
		entry.isRecommendedForRemovalByDefault
	) {
		return (
			<span
				data-intent-authorship="programmatic"
				className="inline-flex items-center gap-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-[10px] text-text-tertiary"
			>
				<ShieldAlert size={10} aria-hidden />
				{entry.channel === "programmatic_prompt_injection_declared_by_delivery_layer" ? "程序注入" : "疑似机器噪声"}
			</span>
		);
	}
	if (entry.channel === "plan_acceptance_sidelong_endorsement") {
		return (
			<span
				data-intent-authorship="endorsed_agent_plan"
				className="inline-flex items-center gap-0.5 rounded border border-status-green/35 bg-status-green/10 px-1.5 py-0.5 text-[10px] text-status-green"
			>
				<CheckCircle2 size={10} aria-hidden />
				用户采纳（Agent 拟定）
			</span>
		);
	}
	if (entry.isAgentAuthoredChannel) {
		return (
			<span
				data-intent-authorship="agent"
				className="inline-flex items-center gap-0.5 rounded border border-status-orange/35 bg-status-orange/10 px-1.5 py-0.5 text-[10px] text-status-orange"
			>
				{agentId ? <AgentBrandIcon agentId={agentId} size={10} /> : <Bot size={10} aria-hidden />}
				Agent 拟定
			</span>
		);
	}
	return (
		<span
			data-intent-authorship="human"
			className="inline-flex items-center gap-0.5 rounded border border-accent/35 bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent"
		>
			<UserCheck size={10} aria-hidden />
			人类输入
		</span>
	);
}

export function TaskConversationIntentEvidenceView({
	messages,
	agentId,
	isLoading = false,
	onLocateMessage,
	hasOlderPages = false,
	onLoadOlder,
	isLoadingOlder = false,
}: {
	messages: readonly RuntimeTaskChatMessage[];
	agentId?: string | null;
	isLoading?: boolean;
	onLocateMessage?: (messageId: string) => void;
	hasOlderPages?: boolean;
	onLoadOlder?: () => void;
	isLoadingOlder?: boolean;
}) {
	const [filterMode, setFilterMode] = useState<IntentEvidenceFilterMode>("all");
	const [hidePureAcknowledgements, setHidePureAcknowledgements] = useState(true);

	const extracted = useMemo(() => extractIntentEvidenceEntries(messages), [messages]);
	const { visibleEntries, hiddenAcknowledgementCount } = useMemo(
		() => filterIntentEvidenceEntries(extracted.entries, filterMode, hidePureAcknowledgements),
		[extracted.entries, filterMode, hidePureAcknowledgements],
	);

	return (
		<div data-task-conversation-intent-evidence-view="" className="space-y-2.5">
			<div className="flex flex-wrap items-center gap-1.5">
				<span className="inline-flex items-center gap-1 text-[11px] text-text-tertiary">
					<Filter size={11} aria-hidden />
					筛选
				</span>
				{(
					[
						{ id: "all", label: "全部意图信号" },
						{ id: "human_high", label: "仅高置信人类指令" },
						{ id: "decisions_and_plans", label: "含决策与计划" },
					] as const
				).map((option) => (
					<button
						key={option.id}
						type="button"
						data-intent-filter={option.id}
						aria-pressed={filterMode === option.id}
						onClick={() => setFilterMode(option.id)}
						className={cn(
							"cursor-pointer rounded-full border px-2 py-0.5 text-[11px] transition-colors",
							filterMode === option.id
								? "border-accent/60 bg-accent/15 font-medium text-text-primary"
								: "border-border bg-surface-1 text-text-secondary hover:bg-surface-2 hover:text-text-primary",
						)}
					>
						{option.label}
					</button>
				))}
				<button
					type="button"
					data-intent-toggle-pure-ack=""
					aria-pressed={hidePureAcknowledgements}
					onClick={() => setHidePureAcknowledgements((current) => !current)}
					className={cn(
						"ml-auto cursor-pointer rounded-full border px-2 py-0.5 text-[11px] transition-colors",
						hidePureAcknowledgements
							? "border-border bg-surface-2 text-text-secondary hover:text-text-primary"
							: "border-accent/40 bg-accent/10 text-text-primary",
					)}
				>
					{hidePureAcknowledgements
						? hiddenAcknowledgementCount > 0
							? `已隐藏 ${hiddenAcknowledgementCount} 条纯确认`
							: "已隐藏纯确认"
						: "显示纯确认"}
				</button>
			</div>

			{extracted.isFallbackDerived ? (
				<div
					role="status"
					data-intent-evidence-fallback-notice=""
					className="flex items-start gap-1.5 rounded-md border border-border bg-surface-1 px-2.5 py-1.5 text-[11px] text-text-secondary"
				>
					<Info size={13} className="mt-0.5 shrink-0 text-text-tertiary" aria-hidden />
					<span>
						{extracted.hasAnyStructuredSignals
							? "部分较早记录来自旧缓存或基础适配器、缺少 11 通道预提取信号，已按逐条降级补齐基础意图线索。"
							: "当前记录尚未包含预提取的 11 通道结构化意图信号（可能来自旧缓存、旧版本对端或基础适配器），已按基础用户输入与决策记录降级呈现。"}
					</span>
				</div>
			) : null}

			{hasOlderPages && onLoadOlder ? (
				<div>
					<button
						type="button"
						disabled={isLoadingOlder}
						onClick={onLoadOlder}
						className="cursor-pointer rounded border border-border bg-surface-1 px-2.5 py-1 text-xs text-text-secondary hover:bg-surface-2 hover:text-text-primary disabled:opacity-50"
					>
						{isLoadingOlder ? "正在加载更早记录…" : "加载更早记录以补全意图脉络"}
					</button>
				</div>
			) : null}

			{isLoading && visibleEntries.length === 0 ? (
				<p role="status" className="text-xs text-text-secondary">
					正在提取用户意图证据…
				</p>
			) : visibleEntries.length === 0 ? (
				<div className="rounded-md border border-border/80 bg-surface-1/60 px-3 py-4 text-center text-xs text-text-secondary">
					<Sparkles size={15} className="mx-auto mb-1 text-text-tertiary" aria-hidden />
					<p>
						{extracted.entries.length > 0
							? "当前筛选条件下没有匹配的意图证据，可切换筛选或取消隐藏纯确认。"
							: "当前已加载会话中暂未提取到用户意图信号。"}
					</p>
				</div>
			) : (
				<ol className="space-y-2" data-intent-evidence-list="">
					{visibleEntries.map((entry, index) => (
						<li
							key={entry.signalId}
							data-intent-evidence-item=""
							data-intent-channel={entry.channel}
							data-intent-confidence={entry.channelConfidence}
							className="rounded-md border border-border/85 bg-surface-1/80 p-2.5 text-xs transition-colors hover:border-border-bright"
						>
							<div className="flex flex-wrap items-center gap-1.5">
								<span className="font-mono text-[10px] text-text-tertiary">#{index + 1}</span>
								{renderAuthorshipBadge(entry, agentId)}
								<span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-medium text-text-primary">
									{entry.author && entry.author !== "human" && entry.author !== "programmatic"
										? "会话上下文"
										: CHANNEL_LABELS[entry.channel]}
								</span>
								{renderConfidenceBadge(entry.channelConfidence)}
								{entry.isPureAcknowledgement ? (
									<span className="rounded bg-surface-2 px-1.5 py-0.5 text-[10px] text-text-tertiary">
										纯确认
									</span>
								) : null}
								{entry.createdAt > 0 ? (
									<span className="ml-auto font-mono text-[10px] text-text-tertiary">
										{formatSignalTime(entry.createdAt)}
									</span>
								) : null}
							</div>
							<p className="mt-1.5 whitespace-pre-wrap break-words text-xs leading-relaxed text-text-primary">
								{entry.textPreview}
							</p>
							{onLocateMessage ? (
								<div className="mt-2 flex items-center justify-end">
									<button
										type="button"
										data-intent-locate-message-id={entry.messageId}
										onClick={() => onLocateMessage(entry.messageId)}
										className="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-surface-2/80 px-2 py-0.5 text-[11px] text-text-secondary hover:bg-surface-2 hover:text-text-primary"
									>
										<span>在上下文中定位</span>
										<ArrowUpRight size={11} aria-hidden />
									</button>
								</div>
							) : null}
						</li>
					))}
				</ol>
			)}
		</div>
	);
}
