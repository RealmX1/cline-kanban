import type { RuntimePendingUserDecisionQuestionAnswerDraft as Answer, CockpitItem } from "@runtime-contract";
import { CornerDownLeft, MessageSquarePlus, Minus, PencilLine, Plus } from "lucide-react";
import { useId, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import { AgentConversationMarkdownContent } from "@/components/detail-panels/agent-conversation-markdown-content";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";

type Question = CockpitItem["orderedQuestions"][number];
type Choice = Question["options"][number];
type Edit = (update: (current: Answer) => Answer) => void;
const inputClass =
	"w-full min-w-0 rounded-md border border-border-bright bg-surface-0 px-3 py-2 text-base outline-accent placeholder:text-text-tertiary";
const noComparison = "提问方没有给出利弊";

/** 只拆显示副本。行内标记和链接保留在同一句，序号、版本与缩写不当句末。 */
export function splitHeadline(text: string) {
	const source = text.trim();
	const line = source.split(/\r?\n/u, 1)[0] ?? "";
	const tokens =
		/https?:\/\/[^\s。！？]+|`+[^`]*`+|\*\*.*?\*\*|__.*?__|\*[^*]+\*|_[^_]+_|\[[^\]]*\]\([^)]+\)|[。！？!?]+[”」’"'）)]*|\.(?=\s|$)/gu;
	let title = line;
	for (const token of line.matchAll(tokens)) {
		const value = token[0];
		if (value.startsWith("[") || value.startsWith("http")) continue;
		const end = token.index + value.length;
		if (value === "." && /(?:^\d+|\b[vV]\d+|\b(?:Mr|Mrs|Dr|etc)|(?:[a-z]\.)+[a-z])\.$/u.test(line.slice(0, end)))
			continue;
		if (value === "." || /[。！？!?.][”」’"'）)]*[*_]*$/u.test(value)) {
			title = line.slice(0, end);
			break;
		}
	}
	return { title, body: source.slice(title.length).trim() };
}

export function QuestionText({ text }: { text: string }) {
	const inline = text.replace(/^(\d+)([.)])(?=\s)/u, "$1\\$2").replace(/^([-*+])(?=\s)/u, "\\$1");
	return (
		<ReactMarkdown allowedElements={["strong", "em", "code", "br", "span"]} unwrapDisallowed>
			{inline}
		</ReactMarkdown>
	);
}

export function QuestionOptions({
	question: q,
	index,
	headline,
	answer,
	change,
	disabled = false,
}: {
	question: Question;
	index: number;
	headline: string;
	answer?: Answer;
	change?: Edit;
	disabled?: boolean;
}) {
	const name = useId();
	const same = q.questionMarkdown === headline;
	const { title, body } = splitHeadline(q.questionMarkdown);
	const detail = same ? "" : q.headerMarkdown ? q.questionMarkdown : body;
	const [comment, setComment] = useState<string | null>(null);
	const [write, setWrite] = useState(q.options.length === 0 || !!answer?.freeformText);
	const selected = answer?.selectedOptionIds ?? [];
	const comments = answer?.optionComments ?? [];
	const annotated = q.options.find((o) => o.optionId === comment);
	const recommended = q.options.find((o) => o.optionId === q.recommendation?.optionId);
	const more = q.options.length > 3;
	const dimensions = q.dimensions ?? [];
	const editable = !!answer && !!change;
	const other = !!q.allowsFreeformAnswer && editable;
	const columns = {
		gridTemplateColumns: `${dimensions.length ? "minmax(48px, 16%) " : ""}repeat(${q.options.length},minmax(0,1fr))`,
	};
	const option = (o: Choice) => {
		const checked = selected.includes(o.optionId);
		const hasNote = comments.some((c) => c.optionId === o.optionId && c.text.trim());
		return (
			<div
				key={o.optionId}
				className={cn(
					"flex min-w-0 flex-wrap items-center gap-x-2 border-border-bright px-2 text-[13px] leading-5 @lg:px-3 @lg:text-sm",
					!more && "border-l first:border-l-0",
					checked ? "bg-accent/15" : "bg-surface-2/60",
				)}
			>
				<label
					htmlFor={editable ? `${name}-${o.optionId}` : undefined}
					className={cn(
						"flex min-h-11 min-w-0 flex-1 items-center gap-1.5 py-2 font-semibold",
						editable && "cursor-pointer",
					)}
				>
					{editable && (
						<input
							className="size-4 shrink-0 accent-accent"
							type={q.selectionMode === "multiple" ? "checkbox" : "radio"}
							name={name}
							id={`${name}-${o.optionId}`}
							aria-label={o.label}
							checked={checked}
							onChange={(e) => {
								const pick = e.currentTarget.checked;
								change((a) => ({
									...a,
									selectedOptionIds:
										q.selectionMode === "single"
											? [o.optionId]
											: pick
												? [...a.selectedOptionIds, o.optionId]
												: a.selectedOptionIds.filter((id) => id !== o.optionId),
								}));
							}}
						/>
					)}
					<span className="min-w-0 whitespace-pre-wrap">
						{o.label}
						{o === recommended && (
							<span className="ml-1 inline-block rounded bg-status-blue/15 px-1.5 text-[11px] text-status-blue">
								推荐
							</span>
						)}
					</span>
				</label>
				{editable && (
					<button
						type="button"
						className={cn(
							"flex min-h-11 min-w-11 items-center justify-center gap-1 text-xs text-text-secondary hover:text-status-blue",
							!more && "w-full @lg:w-auto",
							hasNote && "text-status-blue",
						)}
						aria-label={`给${o.label}添加评论`}
						aria-expanded={o === annotated}
						onClick={() => setComment(o === annotated ? null : o.optionId)}
					>
						<MessageSquarePlus size={15} />
						评论{hasNote ? " 1" : ""}
					</button>
				)}
				{(o.description || o.previewText) && (
					<div className="w-full whitespace-pre-wrap pb-2 text-xs font-normal text-text-secondary">
						{o.description}
						{o.previewText && <pre className="whitespace-pre-wrap">{o.previewText}</pre>}
					</div>
				)}
			</div>
		);
	};
	return (
		<fieldset disabled={disabled} className="@container min-w-0 space-y-2 [overflow-wrap:anywhere]">
			<legend className={cn("whitespace-pre-wrap font-semibold", same && !q.headerMarkdown && "sr-only")}>
				<QuestionText text={q.headerMarkdown ?? title} />
			</legend>
			{detail && <AgentConversationMarkdownContent content={detail} promptPreview />}
			{recommended && (
				<p className="text-sm leading-relaxed text-text-secondary">
					<strong className="text-text-primary">提问方建议选{recommended.label}。</strong>
					{q.recommendation?.reason && <QuestionText text={q.recommendation.reason} />}
				</p>
			)}
			{q.options.length > 0 && (
				<>
					{!dimensions.length && <p className="text-xs text-text-secondary">{noComparison}</p>}
					<div
						data-testid="question-comparison"
						className="max-h-[min(45dvh,34rem)] overflow-auto rounded-lg border border-border-bright [scrollbar-gutter:stable]"
					>
						<div
							className={cn("divide-border-bright border-border-bright", more ? "divide-y" : "grid")}
							style={more ? undefined : columns}
						>
							{!!dimensions.length && !more && (
								<div className="grid place-items-center bg-surface-0/70 text-xs text-text-secondary">维度</div>
							)}
							{q.options.map(option)}
						</div>
						{dimensions.map((d) => (
							<div
								key={d.name}
								className={cn("border-t border-border-bright", !more && "grid")}
								style={more ? undefined : columns}
							>
								<strong className="flex min-w-0 items-center justify-center bg-surface-0/70 p-1.5 text-center text-xs font-medium text-text-secondary @lg:p-3">
									{d.name}
								</strong>
								{q.options.map((o) => {
									const line = d.options.find((t) => t.optionId === o.optionId);
									return (
										<div
											key={o.optionId}
											className={cn(
												"min-w-0 space-y-2 border-border-bright px-2 py-3 text-[13px] @lg:px-3 @lg:text-sm",
												more ? "border-t" : "border-l",
												selected.includes(o.optionId) && "bg-accent/10",
											)}
										>
											{more && <strong>{o.label}</strong>}
											{line ? (
												<>
													<p className="flex gap-1.5 whitespace-pre-wrap">
														<Plus
															aria-label="好处"
															size={15}
															className="mt-0.5 shrink-0 rounded bg-status-green/15 text-status-green"
														/>
														{line.pro}
													</p>
													<p className="flex gap-1.5 whitespace-pre-wrap">
														<Minus
															aria-label="代价"
															size={15}
															className="mt-0.5 shrink-0 rounded bg-status-orange/15 text-status-orange"
														/>
														{line.con}
													</p>
												</>
											) : (
												noComparison
											)}
										</div>
									);
								})}
							</div>
						))}
					</div>
				</>
			)}
			{annotated && change && (
				<label className="block space-y-1 text-xs text-text-secondary">
					<span>
						给「{annotated.label}」的评论 · {selected.includes(annotated.optionId) ? "已选中" : "未选中"}
						，随回答送出
					</span>
					<textarea
						rows={2}
						className={inputClass}
						aria-label={`评论${annotated.label}`}
						maxLength={4000}
						value={comments.find((c) => c.optionId === annotated.optionId)?.text ?? ""}
						onChange={(e) => {
							const text = e.currentTarget.value;
							change((a) => {
								const next = a.optionComments?.filter((c) => c.optionId !== annotated.optionId) ?? [];
								if (text) next.push({ optionId: annotated.optionId, text });
								return { ...a, optionComments: next.length ? next : undefined };
							});
						}}
					/>
				</label>
			)}
			{other && (
				<>
					<div className="flex flex-wrap items-center justify-between gap-x-2">
						<Button
							variant="ghost"
							className="min-h-11 px-1 text-status-blue"
							icon={<PencilLine size={15} />}
							aria-expanded={write}
							onClick={() => setWrite(!write)}
						>
							{write
								? "收起自由回答"
								: answer.freeformText
									? "查看自由回答（随答送出）"
									: "自己写答案（可不选）"}
						</Button>
						{selected.length > 0 && (
							<Button
								variant="ghost"
								className="min-h-11"
								onClick={() => {
									setWrite(true);
									change((a) => ({ ...a, selectedOptionIds: [] }));
								}}
							>
								清除选择
							</Button>
						)}
					</div>
					{write && (
						<textarea
							rows={2}
							className={inputClass}
							aria-label={`第 ${index + 1} 问回答`}
							placeholder="不选任何选项，直接写答案；也可以补充说明"
							maxLength={32000}
							value={answer.freeformText ?? ""}
							onChange={(e) => {
								const text = e.currentTarget.value;
								change((a) => ({ ...a, freeformText: text || null }));
							}}
						/>
					)}
				</>
			)}
		</fieldset>
	);
}

export function QuestionNote({
	item,
	disabled,
	send,
	value,
	setValue,
}: {
	item: CockpitItem;
	disabled: boolean;
	send: (decisionQuestionId: string, text: string) => void;
	value: string;
	setValue: (value: string) => void;
}) {
	const [target, setTarget] = useState(item.orderedQuestions[0]?.decisionQuestionId);
	const composing = useRef(false);
	const text = value.trim();
	if (!target) return null;
	return (
		<form
			className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border-bright bg-surface-0/60 px-2 text-xs text-text-secondary focus-within:border-status-blue @min-[424px]:h-10"
			onSubmit={(e) => {
				e.preventDefault();
				if (!composing.current && text && !disabled) send(target, text);
			}}
		>
			<PencilLine size={14} className="shrink-0 [@media(max-height:833px)]:@max-[424px]:hidden" />
			{item.orderedQuestions.length > 1 ? (
				<select
					className="min-w-0 max-w-20 bg-surface-0"
					disabled={disabled}
					aria-label="要标注的问题"
					value={target}
					onChange={(e) => setTarget(e.target.value)}
				>
					{item.orderedQuestions.map((q, i) => (
						<option key={q.decisionQuestionId} value={q.decisionQuestionId}>
							第 {i + 1} 问
						</option>
					))}
				</select>
			) : null}
			<input
				className="h-full min-w-0 flex-1 bg-transparent text-base @min-[424px]:text-sm text-text-primary outline-none placeholder:text-text-secondary"
				disabled={disabled}
				value={value}
				aria-label="标注问题"
				placeholder="标注问题"
				title="直接写下哪里不清楚，退回不算回答"
				enterKeyHint="send"
				maxLength={4000}
				onChange={(e) => setValue(e.target.value)}
				onCompositionStart={() => {
					composing.current = true;
				}}
				onCompositionEnd={() => {
					composing.current = false;
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter" && (composing.current || e.nativeEvent.isComposing || e.keyCode === 229))
						e.preventDefault();
				}}
			/>
			<button
				type="submit"
				aria-label="退回标注（不作答）"
				disabled={disabled || !text}
				className={cn("inline-flex h-full items-center gap-1 whitespace-nowrap", !!text && "text-status-blue")}
			>
				<CornerDownLeft size={13} />
				<span className="[@media(max-height:833px)]:@max-[424px]:sr-only">退回</span>
			</button>
		</form>
	);
}
