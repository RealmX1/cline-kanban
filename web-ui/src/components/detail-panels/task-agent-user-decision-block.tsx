// 会话流里的「等你拍板」卡片：ACP agent 请求工具授权，或请求批准一份计划（form 型 elicitation）。
// 决策随消息本身持久化（meta.userDecision），所以刷新页面 / 重连之后按钮仍在，不会丢。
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
						: decision.resolvedAnswers
							? Object.values(decision.resolvedAnswers).flat().join(" · ")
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
									<fieldset key={question.id} disabled={disabled} className="space-y-1.5">
										<legend className="mb-1 font-medium">{question.question}</legend>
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
