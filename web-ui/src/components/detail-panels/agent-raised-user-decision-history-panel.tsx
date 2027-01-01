import { ChevronDown, ChevronUp, History, RotateCw } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import {
	AgentRaisedUserDecisionQuestionPrompt,
	RecordedQuestionOptions,
} from "@/components/detail-panels/agent-raised-user-decision-question-content";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { useAgentRaisedUserDecisionHistory } from "@/hooks/use-agent-raised-user-decision-history";
import type {
	RuntimeAgentRaisedUserDecisionHistoryEntry,
	RuntimeAgentRaisedUserDecisionHistoryResolution,
} from "@/runtime/types";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";
import { preserveAgentAuthoredLineBreaksAsMarkdownHardBreaks } from "@/utils/preserve-agent-authored-line-breaks-as-markdown-hard-breaks";

// 问答记录：agent 问过什么、你怎么答的、补充了什么、在哪答的、有没有送达。
// 存在意义见 src/agent-session-history/agent-raised-user-decision-history-builder.ts 文件头。

const HISTORY_RESOLUTION_LABEL: Record<RuntimeAgentRaisedUserDecisionHistoryResolution, string> = {
	native_question_without_confirmed_answer: "提问已结束，未记录到确认的回答",
	answered_in_native_session: "在原生会话作答",
	interrupted_without_answer: "提问已中断，仍未作答",
	failed_without_answer: "提问工具失败，仍未作答",
	answered_in_kanban_panel: "在面板作答",
	user_confirmed_answer_handled: "用户确认已处理",
	answered_in_agent_terminal: "在终端作答",
	declined_in_agent_terminal: "在终端拒答",
	dismissed_in_kanban_panel: "在面板取消",
	cancelled_by_agent_session_transport_switch: "切换 agent 通道时自动取消",
	superseded_by_later_question_without_answer: "未作答，被新问题取代",
};

const HISTORY_RESOLUTION_TONE_CLASS: Record<RuntimeAgentRaisedUserDecisionHistoryResolution, string> = {
	native_question_without_confirmed_answer: "bg-surface-2 text-text-secondary",
	answered_in_native_session: "bg-status-green/10 text-status-green",
	interrupted_without_answer: "bg-surface-2 text-text-secondary",
	failed_without_answer: "bg-surface-2 text-text-secondary",
	answered_in_kanban_panel: "bg-status-green/10 text-status-green",
	user_confirmed_answer_handled: "bg-surface-2 text-text-secondary",
	answered_in_agent_terminal: "bg-status-green/10 text-status-green",
	declined_in_agent_terminal: "bg-surface-2 text-text-secondary",
	dismissed_in_kanban_panel: "bg-surface-2 text-text-secondary",
	cancelled_by_agent_session_transport_switch: "bg-surface-2 text-text-secondary",
	superseded_by_later_question_without_answer: "bg-surface-2 text-text-secondary",
};

// 卡头上了结时刻的前缀词：resolvedAt 对不同结局含义不同（作答 / 拒答 / 取消 / 被新问题取代的那一刻）。
const HISTORY_RESOLVED_AT_PREFIX_LABEL: Record<RuntimeAgentRaisedUserDecisionHistoryResolution, string> = {
	native_question_without_confirmed_answer: "结束于",
	answered_in_native_session: "作答于",
	interrupted_without_answer: "中断于",
	failed_without_answer: "失败于",
	answered_in_kanban_panel: "作答于",
	user_confirmed_answer_handled: "确认于",
	answered_in_agent_terminal: "作答于",
	declined_in_agent_terminal: "拒答于",
	dismissed_in_kanban_panel: "取消于",
	cancelled_by_agent_session_transport_switch: "取消于",
	superseded_by_later_question_without_answer: "被取代于",
};

function isSameLocalCalendarDay(leftEpochMs: number, rightEpochMs: number): boolean {
	return new Date(leftEpochMs).toDateString() === new Date(rightEpochMs).toDateString();
}

// 「提问于」已带日期，同一天的了结时刻只显示钟点，避免卡头重复日期。
function formatResolvedAtOmittingDateWhenSameLocalDayAsAskedAt(askedAt: number, resolvedAt: number): string {
	return isSameLocalCalendarDay(askedAt, resolvedAt)
		? new Date(resolvedAt).toLocaleTimeString()
		: new Date(resolvedAt).toLocaleString();
}

function formatQuestionWaitedDuration(askedAt: number, resolvedAt: number): string {
	const compactElapsed = formatCompactElapsedSince(askedAt, resolvedAt);
	return compactElapsed === "now" ? "<1m" : compactElapsed;
}

// 没有了结时刻（转录截断）时返回 null：整段不显示，绝不回退到其它字段。
function describeHistoryEntryResolvedAtAndQuestionWaitedDuration(
	entry: RuntimeAgentRaisedUserDecisionHistoryEntry,
): string | null {
	if (entry.resolvedAt === null) {
		return null;
	}
	const resolvedAtText = formatResolvedAtOmittingDateWhenSameLocalDayAsAskedAt(entry.askedAt, entry.resolvedAt);
	const questionWaitedDurationText = formatQuestionWaitedDuration(entry.askedAt, entry.resolvedAt);
	return `${HISTORY_RESOLVED_AT_PREFIX_LABEL[entry.resolution]} ${resolvedAtText}（等了 ${questionWaitedDurationText}）`;
}

function describeAnswerDeliveryState(
	answerDeliveryState: RuntimeAgentRaisedUserDecisionHistoryEntry["answerDeliveryState"],
): string | null {
	switch (answerDeliveryState) {
		case "delivered":
			return "已送达 agent";
		case "delivery_failed":
			return "未送达 agent";
		case "delivery_unconfirmed":
			return "答案已保存，送达待确认";
		case "answer_recorded":
			return "等待投递";
		case "delivery_in_progress":
			return "投递中";
		default:
			return null;
	}
}

function AgentRaisedUserDecisionHistoryEntryCard({
	entry,
	initiallyExpanded,
}: {
	entry: RuntimeAgentRaisedUserDecisionHistoryEntry;
	initiallyExpanded: boolean;
}): ReactElement {
	const [isQuestionBodyExpanded, setIsQuestionBodyExpanded] = useState(initiallyExpanded);
	const deliveryDescription = describeAnswerDeliveryState(entry.answerDeliveryState);
	const resolvedAtAndQuestionWaitedDurationDescription =
		describeHistoryEntryResolvedAtAndQuestionWaitedDuration(entry);
	return (
		<article className="space-y-2 rounded-md border border-border bg-surface-1 px-2.5 py-2">
			<header className="flex flex-wrap items-center gap-1.5 text-[11px]">
				<span className={`rounded px-1.5 py-0.5 font-medium ${HISTORY_RESOLUTION_TONE_CLASS[entry.resolution]}`}>
					{HISTORY_RESOLUTION_LABEL[entry.resolution]}
				</span>
				{deliveryDescription ? (
					<span
						className={
							entry.answerDeliveryState === "delivery_failed" ? "text-status-red" : "text-text-secondary"
						}
					>
						{deliveryDescription}
					</span>
				) : null}
				<span className="text-text-tertiary">提问于 {new Date(entry.askedAt).toLocaleString()}</span>
				{resolvedAtAndQuestionWaitedDurationDescription !== null ? (
					<span className="text-text-tertiary">· {resolvedAtAndQuestionWaitedDurationDescription}</span>
				) : null}
				{entry.recordSource === "agent_conversation_transcript" ? (
					<span className="text-text-tertiary">· 来自会话转录</span>
				) : null}
			</header>
			{entry.orderedQuestions.map((question, questionIndex) => {
				const questionAnswer = entry.questionAnswers.find(
					(candidate) => candidate.decisionQuestionId === question.decisionQuestionId,
				);
				return (
					<div key={question.decisionQuestionId} className="min-w-0 space-y-1.5">
						<div className={isQuestionBodyExpanded ? undefined : "max-h-24 overflow-hidden"}>
							<AgentRaisedUserDecisionQuestionPrompt
								question={question}
								questionIndex={questionIndex}
								questionCount={entry.orderedQuestions.length}
							/>
						</div>
						{isQuestionBodyExpanded ? (
							<RecordedQuestionOptions
								question={question}
								selectedLabels={questionAnswer?.selectedOptionLabels}
							/>
						) : null}
						{questionAnswer ? (
							<dl className="space-y-1 rounded-md bg-surface-2 px-2 py-1.5 text-xs text-text-primary">
								{questionAnswer.selectedOptionLabels.length > 0 ? (
									<div className="flex gap-1.5">
										<dt className="shrink-0 text-text-secondary">选择</dt>
										<dd className="min-w-0 font-medium">{questionAnswer.selectedOptionLabels.join("、")}</dd>
									</div>
								) : null}
								{questionAnswer.freeformAnswerText ? (
									<div className="flex gap-1.5">
										<dt className="shrink-0 text-text-secondary">回答</dt>
										<dd className="min-w-0 whitespace-pre-wrap">{questionAnswer.freeformAnswerText}</dd>
									</div>
								) : null}
								{questionAnswer.notesText ? (
									<div className="flex gap-1.5">
										<dt className="shrink-0 text-text-secondary">备注</dt>
										<dd className="min-w-0">
											<AgentConversationMarkdownContent
												content={preserveAgentAuthoredLineBreaksAsMarkdownHardBreaks(
													questionAnswer.notesText,
												)}
											/>
										</dd>
									</div>
								) : null}
								{questionAnswer.selectedOptionLabels.length === 0 &&
								!questionAnswer.freeformAnswerText &&
								!questionAnswer.notesText ? (
									<div className="text-text-secondary">此问未作答</div>
								) : null}
							</dl>
						) : null}
					</div>
				);
			})}
			<button
				type="button"
				className="cursor-pointer text-[11px] text-accent-2 hover:underline"
				onClick={() => setIsQuestionBodyExpanded((value) => !value)}
			>
				{isQuestionBodyExpanded ? "收起题干" : "展开完整题干"}
			</button>
		</article>
	);
}

export function AgentRaisedUserDecisionHistoryPanel({
	workspaceId,
	taskId,
	pendingUserDecisionIdentityForRefresh,
	presentation = "inline",
}: {
	presentation?: "inline" | "toolbar_popover";
	workspaceId: string | null;
	taskId: string;
	pendingUserDecisionIdentityForRefresh: string | null;
}): ReactElement {
	const queryIdentity = JSON.stringify([workspaceId, taskId]);
	const [visibleHistoryIdentity, setVisibleHistoryIdentity] = useState<string | null>(null);
	const isHistoryVisible = visibleHistoryIdentity === queryIdentity;
	const setIsHistoryVisible = (value: boolean | ((previous: boolean) => boolean)) =>
		setVisibleHistoryIdentity((previous) =>
			(typeof value === "function" ? value(previous === queryIdentity) : value) ? queryIdentity : null,
		);
	useEffect(() => setVisibleHistoryIdentity(null), [queryIdentity]);
	const { historyEntries, isLoading, refresh, transcriptRecoveryNotice } = useAgentRaisedUserDecisionHistory({
		workspaceId,
		taskId,
		isHistoryVisible,
		pendingUserDecisionIdentityForRefresh,
	});
	const historyContent = (
		<div
			className={
				presentation === "inline"
					? "max-h-[50vh] space-y-2 overflow-y-auto border-t border-border px-3 py-2"
					: "mx-auto max-w-3xl space-y-3 [overflow-wrap:anywhere]"
			}
		>
			{historyEntries === null ? (
				<p className="text-xs text-text-secondary">正在读取问答记录…</p>
			) : historyEntries.length === 0 ? (
				<p className="text-xs text-text-secondary">这个任务里还没有已了结的 agent 提问。</p>
			) : (
				historyEntries.map((entry) => (
					<AgentRaisedUserDecisionHistoryEntryCard
						key={entry.historyEntryId}
						entry={entry}
						initiallyExpanded={presentation !== "inline"}
					/>
				))
			)}
		</div>
	);
	if (presentation === "toolbar_popover")
		return (
			<Dialog
				open={isHistoryVisible}
				onOpenChange={setIsHistoryVisible}
				size="reading"
				expandable
				contentLabel="问答记录"
				trigger={
					<button
						type="button"
						aria-label={isHistoryVisible ? "收起问答记录" : "展开问答记录"}
						className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-sm px-2 text-xs text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent max-[769px]:h-11 max-[769px]:w-11 max-[769px]:px-0"
					>
						<History size={14} />
						<span className="max-[769px]:hidden">问答{historyEntries ? `（${historyEntries.length}）` : ""}</span>
					</button>
				}
			>
				<DialogHeader title={historyEntries ? `问答记录（${historyEntries.length}）` : "问答记录"}>
					<Button
						variant="ghost"
						size="xs"
						icon={<RotateCw size={12} />}
						disabled={isLoading}
						onClick={() => void refresh()}
						aria-label="刷新问答记录"
					/>
				</DialogHeader>
				<DialogBody>
					{transcriptRecoveryNotice ? (
						<p role="status" className="px-3 py-2 text-xs text-text-secondary">
							{transcriptRecoveryNotice}
						</p>
					) : null}
					{historyContent}
				</DialogBody>
			</Dialog>
		);
	return (
		<section className="shrink-0 border-b border-border" aria-label="问答记录">
			{transcriptRecoveryNotice ? (
				<p role="status" className="px-3 py-2 text-xs text-text-secondary">
					{transcriptRecoveryNotice}
				</p>
			) : null}
			<div className="flex items-center gap-2 px-3 py-1">
				<History size={14} className="shrink-0 text-text-secondary" />
				<button
					type="button"
					className="min-w-0 flex-1 cursor-pointer text-left text-[11px] text-text-secondary hover:text-text-primary"
					onClick={() => setIsHistoryVisible((value) => !value)}
				>
					问答记录{historyEntries ? `（${historyEntries.length}）` : ""}
				</button>
				{isHistoryVisible ? (
					<Button
						variant="ghost"
						size="xs"
						icon={<RotateCw size={12} />}
						disabled={isLoading}
						onClick={() => void refresh()}
						aria-label="刷新问答记录"
					/>
				) : null}
				<Button
					variant="ghost"
					size="xs"
					icon={isHistoryVisible ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
					onClick={() => setIsHistoryVisible((value) => !value)}
					aria-label={isHistoryVisible ? "收起问答记录" : "展开问答记录"}
				/>
			</div>
			{isHistoryVisible ? historyContent : null}
		</section>
	);
}
