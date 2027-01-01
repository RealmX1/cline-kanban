// 会话流里的「等你拍板」卡片：ACP agent 请求工具授权，或请求批准一份计划（form 型 elicitation）。
// 只有当前会话的未结算请求可以提交。回放和只读视图也保留完整问卷。
import { Check, ShieldQuestion, X } from "lucide-react";
import { type ReactElement, useState } from "react";

import { notifyError } from "@/components/app-toaster";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { RuntimeTaskAgentUserDecision, RuntimeTaskAgentUserDecisionOption } from "@/runtime/types";

function isRejectOption(option: RuntimeTaskAgentUserDecisionOption): boolean {
	return option.kind.startsWith("reject") || option.kind.startsWith("deny");
}

function resolveOptionLabel(decision: RuntimeTaskAgentUserDecision, optionId: string | null): string {
	if (!optionId) {
		return "";
	}
	return decision.options.find((option) => option.optionId === optionId)?.label ?? optionId;
}

export function ReadOnlyQuestionnaire({ decision }: { decision: RuntimeTaskAgentUserDecision }): ReactElement {
	const answered = decision.resolvedOutcome === "selected";
	return (
		<div className="w-full space-y-3 whitespace-pre-wrap break-words rounded-md border border-border bg-surface-3/70 px-3 py-2 text-sm text-text-primary">
			<div className="text-xs text-text-secondary">
				{answered ? "已作答" : decision.resolvedOutcome ? "提问已结束，未记录到确认的回答" : "待作答（只读）"}
			</div>
			{decision.questions?.map((question) => {
				const values = answered ? decision.resolvedAnswers?.[question.id] : undefined;
				return (
					<div key={question.id} className="space-y-1.5">
						{question.header && <div className="text-xs text-text-secondary">{question.header}</div>}
						<p className="font-medium">{question.question}</p>
						{(question.multiple || question.freeText) && (
							<div className="text-xs text-text-secondary">
								{[question.multiple && "可多选", question.freeText && "可自由填写"].filter(Boolean).join(" · ")}
							</div>
						)}
						{question.options.map((option) => (
							<div key={option.label} className="flex items-start gap-1.5">
								{values?.includes(option.label) ? (
									<Check size={14} className="mt-1 shrink-0 text-status-green" />
								) : (
									<span className="w-3.5 shrink-0 text-center text-text-tertiary">·</span>
								)}
								<div>
									{option.label}
									{option.description && (
										<div className="text-xs text-text-secondary">{option.description}</div>
									)}
								</div>
							</div>
						))}
						{answered && (
							<p className="rounded bg-surface-2 px-2 py-1 text-xs">
								回答　{values?.join("\n") || "答案详情不可用"}
							</p>
						)}
					</div>
				);
			})}
		</div>
	);
}

export function TaskAgentUserDecisionBlock({
	taskId,
	decision,
	promptMarkdown,
	disabledReason,
	onResolveDecision,
}: {
	taskId: string;
	decision: RuntimeTaskAgentUserDecision;
	promptMarkdown: string;
	disabledReason?: string;
	onResolveDecision: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<{ ok: boolean; message?: string }>;
}): ReactElement {
	// 自由输入可能正好是某个选项的前缀，保留原文到提交时再合并。
	const [drafts, setDrafts] = useState(new Map<string, { checked: string[]; text: string }>());
	const answers = Object.fromEntries(
		(decision.questions ?? []).map(({ id }) => {
			const draft = drafts.get(id);
			const values = [...(draft?.checked ?? []), draft?.text ?? ""].map((value) => value.trim()).filter(Boolean);
			return [id, [...new Set(values)]];
		}),
	);
	const [isSubmitting, setIsSubmitting] = useState(false);
	const isResolved = decision.resolvedOutcome !== null;
	const disabled = isSubmitting || Boolean(disabledReason);
	const incomplete = decision.questions?.some(({ id }) => !answers[id]?.length);

	const submitDecision = async (optionId: string | null, form?: Record<string, string[]>): Promise<void> => {
		if (disabled || isResolved || (form && incomplete)) return;
		setIsSubmitting(true);
		try {
			const response = form
				? await onResolveDecision(taskId, decision.decisionId, optionId, form)
				: await onResolveDecision(taskId, decision.decisionId, optionId);
			if (!response.ok) {
				notifyError(response.message ?? "Could not send that decision to the agent.");
			}
		} catch (error) {
			notifyError(error instanceof Error ? error.message : String(error));
		} finally {
			setIsSubmitting(false);
		}
	};

	if (isResolved && decision.questions) return <ReadOnlyQuestionnaire decision={decision} />;
	return (
		<div
			data-pending-decision={!isResolved ? decision.decisionId : undefined}
			className="w-full rounded-md border border-status-orange/40 bg-surface-3/70 px-3 py-2 text-sm text-text-primary"
		>
			<div className="mb-1 flex items-center gap-1.5 text-xs uppercase tracking-wide text-status-orange">
				<ShieldQuestion size={12} />
				{decision.nativePlan
					? isResolved
						? "计划"
						: decision.nativePlan.approved
							? "已批准并切换，未开始执行"
							: "待审批计划"
					: decision.questions
						? "回答问题"
						: decision.kind === "tool_permission"
							? "Permission requested"
							: "Approval requested"}
			</div>
			<AgentConversationMarkdownContent content={promptMarkdown} />
			{isResolved ? (
				<div className="mt-2 flex items-center gap-1.5 text-xs text-text-secondary">
					{decision.resolvedOutcome === "selected" ? <Check size={12} /> : <X size={12} />}
					{decision.nativePlan
						? decision.resolvedOutcome !== "selected"
							? "计划已失效"
							: decision.resolvedOptionId === "act"
								? "已批准 · 已切换到 Act"
								: "继续修改 · Plan"
						: decision.resolvedOutcome === "selected"
							? `You chose "${resolveOptionLabel(decision, decision.resolvedOptionId)}"`
							: "Cancelled"}
				</div>
			) : (
				<div className="mt-2 flex flex-wrap gap-1.5">
					{disabledReason && (
						<p role="status" className="w-full text-xs text-status-orange">
							{disabledReason}
						</p>
					)}
					{decision.questions && (
						<form
							className="w-full space-y-3"
							onSubmit={(event) => {
								event.preventDefault();
								void submitDecision(null, answers);
							}}
						>
							{decision.questions.map((question) => {
								const { checked, text } = drafts.get(question.id) ?? { checked: [], text: "" };
								const update = (next: { checked: string[]; text: string }) =>
									setDrafts((current) => new Map(current).set(question.id, next));
								return (
									<fieldset
										key={question.id}
										disabled={disabled}
										className="min-w-0 space-y-1.5 whitespace-pre-wrap break-words"
									>
										<legend className="mb-1 font-medium">
											{question.header && (
												<span className="block text-xs text-text-secondary">{question.header}</span>
											)}
											{question.question}
										</legend>
										{question.options.map((option) => (
											<label className="flex items-start gap-2" key={option.label}>
												<input
													className="mt-1"
													type={question.multiple ? "checkbox" : "radio"}
													name={decision.decisionId + question.id}
													checked={checked.includes(option.label)}
													onChange={(event) =>
														update({
															checked: question.multiple
																? event.target.checked
																	? [...checked, option.label]
																	: checked.filter((x) => x !== option.label)
																: [option.label],
															text: question.multiple ? text : "",
														})
													}
												/>
												<span>
													{option.label}
													{option.description && (
														<span className="block text-xs text-text-secondary">
															{option.description}
														</span>
													)}
												</span>
											</label>
										))}
										{question.freeText && (
											<textarea
												aria-label={question.question}
												placeholder="输入回答"
												className="w-full rounded border border-border bg-surface-2 p-2 text-sm"
												maxLength={16000}
												value={text}
												onChange={(e) =>
													update({ checked: question.multiple ? checked : [], text: e.target.value })
												}
											/>
										)}
									</fieldset>
								);
							})}
							<Button type="submit" size="sm" disabled={disabled || incomplete}>
								提交回答
							</Button>
						</form>
					)}

					{decision.options.map((option) => (
						<Button
							key={option.optionId}
							size="sm"
							variant={isRejectOption(option) ? "danger" : "primary"}
							disabled={disabled}
							onClick={() => {
								void submitDecision(option.optionId);
							}}
							className={cn(isSubmitting && "opacity-60")}
						>
							{option.label}
						</Button>
					))}
				</div>
			)}
		</div>
	);
}
