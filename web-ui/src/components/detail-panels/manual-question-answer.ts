import type { RuntimeAgentRaisedPendingUserDecision } from "@/runtime/types";

// 人工粘贴与系统尝试分开。不能带答案投递标识，也不能断言原生调用已经中断。
export function recordedOptionLabel(decision: RuntimeAgentRaisedPendingUserDecision, index: number, id: string) {
	return (
		decision.orderedQuestions[index]?.options.find((o) => o.optionId === id)?.label ??
		(index === 0 ? decision.options.find((o) => o.optionId === id)?.label : undefined) ??
		id
	);
}
export function recordedQuestionAnswer(decision: RuntimeAgentRaisedPendingUserDecision, index: number) {
	const question = decision.orderedQuestions[index];
	if (!question) return undefined;
	const answers = decision.recordedAnswerQuestionAnswers;
	const answer =
		answers?.find((a) => a.decisionQuestionId === question.decisionQuestionId) ??
		(index === 0 && answers?.length === 1 && answers[0]?.decisionQuestionId === "question-0"
			? answers[0]
			: undefined);
	if (!answer || index !== 0) return answer;
	const selectedOptionIds = answer.selectedOptionIds.map((id) => {
		if (question.options.some((o) => o.optionId === id)) return id;
		const legacy = decision.options.find((o) => o.optionId === id);
		const matches = question.options.filter((o) => o.label === legacy?.label);
		return matches.length === 1 ? (matches[0]?.optionId ?? id) : id;
	});
	return { ...answer, selectedOptionIds };
}
export function formatManualQuestionAnswer(decision: RuntimeAgentRaisedPendingUserDecision) {
	const lines = ["以下是我在看板中保存的问答，请结合这些答复继续。"];
	for (const [index, question] of decision.orderedQuestions.entries()) {
		const answer = recordedQuestionAnswer(decision, index);
		lines.push(
			"",
			`问题 ${index + 1}${question.headerMarkdown ? `（${question.headerMarkdown}）` : ""}`,
			question.questionMarkdown,
			question.selectionMode === "multiple" ? "多选" : "单选",
		);
		for (const option of question.options) {
			const selected = answer?.selectedOptionIds.includes(option.optionId);
			lines.push((selected ? "- [已选] " : "- [未选] ") + option.label);
			if (option.description) lines.push(option.description);
			if (option.previewText) lines.push(option.previewText);
			for (const dimension of question.dimensions ?? []) {
				const detail = dimension.options.find((item) => item.optionId === option.optionId);
				if (detail) lines.push(`${dimension.name}　优点：${detail.pro}　缺点：${detail.con}`);
			}
			if (question.recommendation?.optionId === option.optionId)
				lines.push(`原推荐理由：${question.recommendation.reason}`);
			const comment = answer?.optionComments?.find((c) => c.optionId === option.optionId);
			if (comment?.text.trim()) lines.push(`选项评论：${comment.text}`);
		}
		for (const id of answer?.selectedOptionIds ?? []) {
			if (!question.options.some((o) => o.optionId === id))
				lines.push(`原选择：${recordedOptionLabel(decision, index, id)}`);
		}
		for (const note of answer?.optionComments ?? []) {
			if (note.text.trim() && !question.options.some((o) => o.optionId === note.optionId))
				lines.push(`选项评论（${recordedOptionLabel(decision, index, note.optionId)}）：${note.text}`);
		}
		if (answer?.freeformText) lines.push(`用户回答：${answer.freeformText}`);
		if (!answer?.selectedOptionIds.length && !answer?.freeformText) lines.push("未选择选项，未填写自由回答。");
	}
	return lines.join("\n");
}
