import * as Checkbox from "@radix-ui/react-checkbox";
import { Check, ChevronDown, ChevronUp, CircleHelp, RotateCw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
	AgentRaisedUserDecisionOptionPreview,
	AgentRaisedUserDecisionOptionText,
	AgentRaisedUserDecisionQuestionPrompt,
	RecordedQuestionOptions,
} from "@/components/detail-panels/agent-raised-user-decision-question-content";
import { TaskPromptComposer } from "@/components/task-prompt-composer";
import { AgentBrandIcon, resolveAgentDisplayName } from "@/components/ui/agent-brand-icon";
import { Button } from "@/components/ui/button";
import type { PendingUserDecisionQuestionAnswerDraft } from "@/hooks/use-agent-raised-pending-user-decision";
import { useAgentRaisedPendingUserDecisionAnswerDraft } from "@/hooks/use-agent-raised-pending-user-decision-answer-draft";
import {
	FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS,
	useFormPrimaryActionSubmitKeyboardShortcut,
} from "@/hooks/use-form-primary-action-submit-keyboard-shortcut";
import type { RuntimeAgentRaisedPendingUserDecision } from "@/runtime/types";
import { writeTextToSystemClipboardWithInsecureContextFallback as copyText } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";
import { formatManualQuestionAnswer, recordedOptionLabel, recordedQuestionAnswer } from "./manual-question-answer";

// 调用方必须以 workspace + task + decision 作为 key 挂载本组件：草稿选择、展开状态属于「这一次提问」，
// 换了问题就该从头开始，而不是把上一题勾选的选项 id 带进新题。
export function AgentRaisedPendingUserDecisionPanel({
	workspaceId,
	decision,
	isSubmitting,
	onAnswer,
	onDismiss,
	onReconcileDelivery,
	onConfirmHandled,
	onFillAnswer,
	agentResponseGenerationTurnSequence,
	isAgentStoppedOnThisQuestionSelectorInLiveTerminal,
	isQuestionRaisedByEarlierAgentSessionIncarnation,
	onDecisionNoLongerPending,
}: {
	workspaceId: string | null;
	decision: RuntimeAgentRaisedPendingUserDecision;
	isSubmitting: boolean;
	onAnswer: (answers: PendingUserDecisionQuestionAnswerDraft[]) => Promise<boolean>;
	onDismiss: () => Promise<boolean>;
	onReconcileDelivery?: () => Promise<boolean>;
	onConfirmHandled?: () => Promise<boolean>;
	onFillAnswer?: (text: string) => void;
	agentResponseGenerationTurnSequence: number;
	// agent 此刻正停在终端里这道题的交互式选择器上：默认在终端作答，面板折叠但可手动展开作答。
	isAgentStoppedOnThisQuestionSelectorInLiveTerminal: boolean;
	// 提问它的会话活体已不是当前活体（Kanban / 系统重启后 resume、会话被回收后重建），或来源不明（转录补录）：
	// 选择器早已不在而问题仍未回答——这是用户必须回来处理的时刻，面板主动弹出。
	// 刻意**不**用「选择器从在线变为不在线」触发：用户在同一会话里拒答后继续工作时它同样成立，
	// 那时弹出面板只会打断人（Claude 的终端拒答不触发任何 hook，账本无从得知这次拒答）。
	isQuestionRaisedByEarlierAgentSessionIncarnation: boolean;
	onDecisionNoLongerPending?: () => void;
}) {
	const [isExpanded, setIsExpanded] = useState(
		decision.recordedAnswerQuestionAnswers === null && !isAgentStoppedOnThisQuestionSelectorInLiveTerminal,
	);
	const [questionsPreparingImages, setQuestionsPreparingImages] = useState<ReadonlySet<string>>(new Set());
	const initialAgentResponseGenerationTurnSequenceRef = useRef(agentResponseGenerationTurnSequence);
	const { questionAnswerDrafts, updateQuestionAnswerDraft, discardAnswerDraft, draftSaveStatusText } =
		useAgentRaisedPendingUserDecisionAnswerDraft({ workspaceId, decision, onDecisionNoLongerPending });
	const requiresAnswerInCodexTerminal =
		decision.agentId === "codex" && isAgentStoppedOnThisQuestionSelectorInLiveTerminal;
	const answerIsRecordedButNotYetDelivered = decision.recordedAnswerQuestionAnswers !== null;
	const answers = useMemo(
		() =>
			decision.orderedQuestions.map((question) => ({
				decisionQuestionId: question.decisionQuestionId,
				optionComments: questionAnswerDrafts.find(
					(answer) => answer.decisionQuestionId === question.decisionQuestionId,
				)?.optionComments,
				selectedOptionIds:
					questionAnswerDrafts.find((answer) => answer.decisionQuestionId === question.decisionQuestionId)
						?.selectedOptionIds ?? [],
				freeformText:
					questionAnswerDrafts
						.find((answer) => answer.decisionQuestionId === question.decisionQuestionId)
						?.freeformText?.trim() || null,
			})),
		[decision.orderedQuestions, questionAnswerDrafts],
	);

	useEffect(() => {
		// 用户绕过面板、直接在终端提交 prompt 时，hook 会先推进 turnSequence；问题仍保留在 durable
		// 账本中，但面板自动折叠，避免挡住正在继续的会话。恢复会话本身不推进序号，因此不会误折叠。
		if (agentResponseGenerationTurnSequence > initialAgentResponseGenerationTurnSequenceRef.current) {
			setIsExpanded(false);
		}
	}, [agentResponseGenerationTurnSequence]);

	const hasUserManuallyToggledPendingUserDecisionPanelExpansionRef = useRef(false);
	const wasRaisedByEarlierAgentSessionIncarnationRef = useRef(isQuestionRaisedByEarlierAgentSessionIncarnation);
	useEffect(() => {
		const turnHasAdvancedSinceMount =
			agentResponseGenerationTurnSequence > initialAgentResponseGenerationTurnSequenceRef.current;
		if (
			!answerIsRecordedButNotYetDelivered &&
			!turnHasAdvancedSinceMount &&
			!hasUserManuallyToggledPendingUserDecisionPanelExpansionRef.current &&
			!wasRaisedByEarlierAgentSessionIncarnationRef.current &&
			isQuestionRaisedByEarlierAgentSessionIncarnation
		) {
			setIsExpanded(true);
		}
		wasRaisedByEarlierAgentSessionIncarnationRef.current = isQuestionRaisedByEarlierAgentSessionIncarnation;
	}, [
		isQuestionRaisedByEarlierAgentSessionIncarnation,
		answerIsRecordedButNotYetDelivered,
		agentResponseGenerationTurnSequence,
	]);
	useEffect(() => {
		if (answerIsRecordedButNotYetDelivered) setIsExpanded(false);
	}, [answerIsRecordedButNotYetDelivered]);

	// 面板可能先于会话 summary 挂载（或先于 summary 推进到提问回合）：那一刻「选择器在终端上」被算成 false，
	// 面板以展开态出现。之后 summary 到达、确认选择器其实就在当前活体终端上时，收回到默认折叠，
	// 让「可在终端作答」的引导露出来。用户已手动展开 / 折叠过就不再替人收回。
	const wasAgentStoppedOnThisQuestionSelectorInLiveTerminalRef = useRef(
		isAgentStoppedOnThisQuestionSelectorInLiveTerminal,
	);
	useEffect(() => {
		if (
			!wasAgentStoppedOnThisQuestionSelectorInLiveTerminalRef.current &&
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal &&
			!hasUserManuallyToggledPendingUserDecisionPanelExpansionRef.current
		) {
			setIsExpanded(false);
		}
		wasAgentStoppedOnThisQuestionSelectorInLiveTerminalRef.current =
			isAgentStoppedOnThisQuestionSelectorInLiveTerminal;
	}, [isAgentStoppedOnThisQuestionSelectorInLiveTerminal]);
	const toggleExpansionByUserAndStopAutomaticCollapse = () => {
		hasUserManuallyToggledPendingUserDecisionPanelExpansionRef.current = true;
		setIsExpanded((value) => !value);
	};

	const primaryActionDisabled =
		isSubmitting ||
		requiresAnswerInCodexTerminal ||
		questionsPreparingImages.size > 0 ||
		answerIsRecordedButNotYetDelivered ||
		!isExpanded;
	const submitAnswers = async () => {
		if (await onAnswer(answers)) {
			discardAnswerDraft();
			setIsExpanded(false);
		}
	};
	const handlePrimaryActionKeyDown = useFormPrimaryActionSubmitKeyboardShortcut({
		onSubmit: submitAnswers,
		disabled: primaryActionDisabled,
	});
	const headerTitle = answerIsRecordedButNotYetDelivered
		? decision.answerDeliveryState === "delivery_failed"
			? "答案已保存，尚未送达 agent"
			: decision.answerDeliveryState === "answer_recorded"
				? "答案已保存，等待投递"
				: decision.answerDeliveryState === "delivery_in_progress"
					? "正在投递，请稍候"
					: "答案已保存，送达待确认"
		: isAgentStoppedOnThisQuestionSelectorInLiveTerminal
			? "Agent 正在终端里等你回答一个问题"
			: "Agent 有一个尚未回答的问题";
	const headerHint =
		!answerIsRecordedButNotYetDelivered && isAgentStoppedOnThisQuestionSelectorInLiveTerminal && !isExpanded
			? requiresAnswerInCodexTerminal
				? "请在终端作答，可展开查看问题"
				: "可直接在终端作答，或展开在此作答"
			: null;

	return (
		<section
			onKeyDown={handlePrimaryActionKeyDown}
			className="shrink-0 border-b border-status-gold/30 bg-status-gold/5"
			aria-label="Agent 等待你的回答"
			data-verification-anchor="agent-raised-pending-user-decision-panel"
		>
			<div className="flex items-center gap-2 px-3 py-2">
				{decision.agentId ? (
					<AgentBrandIcon
						agentId={decision.agentId}
						size={16}
						title={resolveAgentDisplayName(decision.agentId)}
						badge={
							<span
								className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-accent"
								aria-hidden="true"
							/>
						}
					/>
				) : (
					<CircleHelp size={16} className="shrink-0 text-status-gold" />
				)}
				<button
					type="button"
					className="flex min-w-0 flex-1 cursor-pointer items-baseline gap-2 text-left"
					onClick={toggleExpansionByUserAndStopAutomaticCollapse}
				>
					<span className="truncate text-xs font-medium text-text-primary">{headerTitle}</span>
					{headerHint ? <span className="truncate text-[11px] text-text-secondary">{headerHint}</span> : null}
				</button>
				<Button
					variant="ghost"
					size="xs"
					icon={isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
					onClick={toggleExpansionByUserAndStopAutomaticCollapse}
					aria-label={isExpanded ? "折叠问题" : "展开问题"}
				/>
			</div>
			{isExpanded ? (
				<div className="max-h-[55vh] space-y-4 overflow-y-auto border-t border-status-gold/20 px-3 py-3">
					{decision.nativeToolCallOutcome && !answerIsRecordedButNotYetDelivered ? (
						<p role="status" className="text-xs text-text-secondary">
							{decision.nativeToolCallOutcome === "interrupted_without_answer"
								? "上次提问已中断，尚未收到完整答案。可以在这里继续回答。"
								: "上次提问工具未完成，尚未收到完整答案。可以在这里继续回答。"}
						</p>
					) : null}
					{answerIsRecordedButNotYetDelivered ? (
						<RecordedAnswerAwaitingDelivery
							decision={decision}
							isSubmitting={isSubmitting}
							onRetryDelivery={() => onAnswer(decision.recordedAnswerQuestionAnswers ?? [])}
							onReconcileDelivery={onReconcileDelivery}
							onConfirmHandled={onConfirmHandled}
							onFillAnswer={isAgentStoppedOnThisQuestionSelectorInLiveTerminal ? undefined : onFillAnswer}
						/>
					) : (
						<>
							{decision.orderedQuestions.map((question, questionIndex) => {
								const questionAnswerDraft = questionAnswerDrafts.find(
									(answer) => answer.decisionQuestionId === question.decisionQuestionId,
								);
								const selectedOptionIds = questionAnswerDraft?.selectedOptionIds ?? [];
								const selectedOptionWithPreview = question.options.find(
									(option) => selectedOptionIds.includes(option.optionId) && option.previewText,
								);
								return (
									<fieldset key={question.decisionQuestionId} className="min-w-0 space-y-2">
										<legend className="sr-only">
											{question.headerMarkdown ? `${question.headerMarkdown}：` : ""}
											{question.questionMarkdown}
										</legend>
										<AgentRaisedUserDecisionQuestionPrompt
											question={question}
											questionIndex={questionIndex}
											questionCount={decision.orderedQuestions.length}
										/>
										<div className="space-y-1.5">
											{question.options.map((option) => {
												const optionInputId = `${decision.decisionId}-${question.decisionQuestionId}-${option.optionId}`;
												const checked = selectedOptionIds.includes(option.optionId);
												return (
													<label
														key={option.optionId}
														htmlFor={optionInputId}
														className={`flex cursor-pointer items-start gap-2 rounded-md border px-2 py-1.5 ${
															checked ? "border-accent bg-surface-2" : "border-transparent bg-surface-2"
														}`}
													>
														{question.selectionMode === "single" ? (
															<input
																id={optionInputId}
																type="radio"
																name={`${decision.decisionId}:${question.decisionQuestionId}`}
																value={option.optionId}
																checked={checked}
																onChange={() =>
																	updateQuestionAnswerDraft(question.decisionQuestionId, {
																		selectedOptionIds: [option.optionId],
																	})
																}
																className="mt-1 size-3.5 shrink-0 accent-accent"
															/>
														) : (
															<Checkbox.Root
																id={optionInputId}
																checked={checked}
																onCheckedChange={(nextChecked) =>
																	updateQuestionAnswerDraft(question.decisionQuestionId, {
																		selectedOptionIds:
																			nextChecked === true
																				? [...selectedOptionIds, option.optionId]
																				: selectedOptionIds.filter((id) => id !== option.optionId),
																	})
																}
																className="mt-1 flex size-3.5 shrink-0 items-center justify-center rounded-sm border border-border-bright data-[state=checked]:border-accent data-[state=checked]:bg-accent"
															>
																<Checkbox.Indicator>
																	<Check size={10} />
																</Checkbox.Indicator>
															</Checkbox.Root>
														)}
														<AgentRaisedUserDecisionOptionText option={option} />
													</label>
												);
											})}
										</div>
										{selectedOptionWithPreview?.previewText ? (
											<AgentRaisedUserDecisionOptionPreview
												previewText={selectedOptionWithPreview.previewText}
											/>
										) : null}
										{questionAnswerDraft?.optionComments?.map((c) => (
											<p key={c.optionId} className="text-xs text-text-secondary">
												选项评论 ·{" "}
												{question.options.find((o) => o.optionId === c.optionId)?.label ?? c.optionId}　
												{c.text}
											</p>
										))}
										{question.allowsFreeformAnswer ? (
											<TaskPromptComposer
												value={questionAnswerDraft?.freeformText ?? ""}
												onImagePreparationPendingChange={(pending) =>
													setQuestionsPreparingImages((current) => {
														if (current.has(question.decisionQuestionId) === pending) return current;
														const next = new Set(current);
														if (pending) next.add(question.decisionQuestionId);
														else next.delete(question.decisionQuestionId);
														return next;
													})
												}
												onValueChange={(value) =>
													updateQuestionAnswerDraft(question.decisionQuestionId, {
														freeformText: value,
													})
												}
												placeholder={
													questionIndex === 0 ? "其他回答或补充说明" : "此问题的其他回答或补充说明"
												}
												workspaceId={workspaceId}
												minimumTextareaHeight={56}
											/>
										) : null}
									</fieldset>
								);
							})}
							{isAgentStoppedOnThisQuestionSelectorInLiveTerminal ? (
								<p className="text-[11px] text-text-secondary">
									{requiresAnswerInCodexTerminal
										? "请在 Codex 终端中完成当前选择题；会话恢复后，可在此面板回答尚未完成的问题。"
										: "提交后会先在终端里按 Esc 关闭提问选择器，再把你的答案作为一条消息发给 agent。"}
								</p>
							) : null}
							<div className="flex justify-end gap-2">
								{draftSaveStatusText ? (
									<span role="status" className="mr-auto self-center text-[11px] text-text-secondary">
										{draftSaveStatusText}
									</span>
								) : null}
								<Button
									variant="ghost"
									size="sm"
									icon={<X size={14} />}
									disabled={isSubmitting}
									onClick={async () => {
										if (await onDismiss()) discardAnswerDraft();
									}}
								>
									取消问题
								</Button>
								<Button
									variant="primary"
									size="sm"
									{...FORM_PRIMARY_ACTION_SUBMIT_SHORTCUT_BUTTON_PROPS}
									disabled={primaryActionDisabled}
									onClick={() => void submitAnswers()}
								>
									提交回答
								</Button>
							</div>
						</>
					)}
				</div>
			) : null}
		</section>
	);
}

// 答案已 durable 记下但没送达：如实回显用户答了什么、卡在哪，并给一个明确的重试入口。
// 账本不允许覆盖已记下的答案（防止重复投递两份不同答案），所以这里只读、不给改。
function RecordedAnswerAwaitingDelivery({
	decision,
	isSubmitting,
	onRetryDelivery,
	onReconcileDelivery,
	onConfirmHandled,
	onFillAnswer,
}: {
	decision: RuntimeAgentRaisedPendingUserDecision;
	isSubmitting: boolean;
	onRetryDelivery: () => Promise<boolean>;
	onReconcileDelivery?: () => Promise<boolean>;
	onConfirmHandled?: () => Promise<boolean>;
	onFillAnswer?: (text: string) => void;
}) {
	return (
		<div className="space-y-3">
			{decision.orderedQuestions.map((question, questionIndex) => {
				const recordedAnswer = recordedQuestionAnswer(decision, questionIndex);
				const selectedLabels = (recordedAnswer?.selectedOptionIds ?? []).map((optionId) =>
					recordedOptionLabel(decision, questionIndex, optionId),
				);
				return (
					<div key={question.decisionQuestionId} className="min-w-0 space-y-1.5">
						<AgentRaisedUserDecisionQuestionPrompt
							question={question}
							questionIndex={questionIndex}
							questionCount={decision.orderedQuestions.length}
						/>
						<RecordedQuestionOptions question={question} selectedIds={recordedAnswer?.selectedOptionIds ?? []} />
						<div className="rounded-md bg-surface-2 px-2 py-1.5 text-xs text-text-primary">
							{selectedLabels.length > 0 ? <div>你的选择：{selectedLabels.join("、")}</div> : null}
							{recordedAnswer?.optionComments
								?.filter((c) => c.text.trim())
								.map((c) => (
									<p key={c.optionId}>
										选项评论 · {recordedOptionLabel(decision, questionIndex, c.optionId)}　{c.text}
									</p>
								))}
							{recordedAnswer?.freeformText ? (
								<div className="whitespace-pre-wrap">补充说明：{recordedAnswer.freeformText}</div>
							) : null}
							{selectedLabels.length === 0 && !recordedAnswer?.freeformText ? (
								<div className="text-text-secondary">未选择任何选项，也未填写补充说明</div>
							) : null}
						</div>
					</div>
				);
			})}
			<p role="status" className="text-[11px] text-text-secondary">
				{decision.answerDeliveryState === "delivery_failed"
					? "未送达原因：" +
						(decision.lastAnswerDeliveryFailureReason?.replace(/^Error:\s*/u, "").trim() ||
							"投递未开始，可重试。")
					: decision.answerDeliveryState === "delivery_unconfirmed"
						? "确认进度：" +
							(decision.lastAnswerDeliveryFailureReason?.replace(/^Error:\s*/u, "").trim() ||
								"尚无足够的接受证据。") +
							" 请先检查终端，避免重复发送。"
						: decision.answerDeliveryState === "delivery_in_progress"
							? "正在投递，请勿重复发送。"
							: "可投递已保存的回答。"}
			</p>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					variant="ghost"
					onClick={async () => {
						try {
							await copyText(formatManualQuestionAnswer(decision));
							toast.success("已复制完整问答。");
						} catch {
							toast.error("复制失败，请手动选中问答复制。");
						}
					}}
				>
					复制完整问答
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={!onFillAnswer || isSubmitting || decision.answerDeliveryState === "delivery_in_progress"}
					onClick={() => {
						if (decision.answerDeliveryState === "delivery_unconfirmed")
							toast.warning("请核对终端是否已收到回答，避免重复发送。");
						onFillAnswer?.(`\n${formatManualQuestionAnswer(decision)}\n`);
					}}
				>
					填入终端
				</Button>
				<span className="text-[11px] text-text-secondary">填入后请核对，按回车发送。</span>
			</div>
			<div className="flex flex-wrap justify-end gap-2">
				<Button
					variant="ghost"
					size="sm"
					disabled={isSubmitting || decision.answerDeliveryState === "delivery_in_progress" || !onConfirmHandled}
					onClick={() => void onConfirmHandled?.()}
				>
					我已在终端确认处理
				</Button>
				<Button
					variant="ghost"
					size="sm"
					icon={<RotateCw size={14} />}
					disabled={isSubmitting || !onReconcileDelivery}
					onClick={() => void onReconcileDelivery?.()}
				>
					重新核验送达
				</Button>
				{decision.answerDeliveryState === "delivery_failed" ||
				decision.answerDeliveryState === "answer_recorded" ? (
					<Button
						variant="primary"
						size="sm"
						icon={<RotateCw size={14} />}
						disabled={isSubmitting}
						onClick={() => void onRetryDelivery()}
					>
						{decision.answerDeliveryState === "answer_recorded" ? "投递已保存的回答" : "重试投递"}
					</Button>
				) : null}
			</div>
		</div>
	);
}
