import type {
	RuntimePendingUserDecisionQuestionAnswerDraft as Answer,
	CockpitAction,
	CockpitItem,
	CockpitReceipt,
} from "@runtime-contract";
import { CalendarClock, CheckCircle2, MessageSquarePlus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { cockpitClient } from "./entry";
import { accessLost, confirmAccess, hasPendingSubmission, type OnChange, requestKey, useRequest } from "./request";

type ItemProps = { item: CockpitItem; onChange: OnChange };
function answerTarget(item: CockpitItem) {
	return {
		itemId: item.itemId,
		occurrenceId: item.occurrenceId,
		revision: item.revision,
		questionId: item.questionId ?? undefined,
	};
}
function initialAnswers(item: CockpitItem): Answer[] {
	return item.orderedQuestions.map(
		(q) =>
			item.draft?.orderedQuestionAnswers.find((a) => a.decisionQuestionId === q.decisionQuestionId) ?? {
				decisionQuestionId: q.decisionQuestionId,
				selectedOptionIds: [],
				freeformText: null,
			},
	);
}
// 一个修订只保留一份编辑和一次在途保存。切换表单不会重置未保存状态。
type Edit = { version: number; answers: Answer[]; status: "dirty" | "saved" | "failed" | "conflict" | "remote" };
type Group = { latest?: Edit; saving?: Edit; listeners: Set<(edit: Edit) => void>; expiry?: number };
const drafts = new Map<string, Group>();

export function clearAnswerDrafts() {
	for (const group of drafts.values()) window.clearTimeout(group.expiry);
	drafts.clear();
}
function unsaved(edit: Edit) {
	return edit.status !== "saved" && edit.status !== "remote";
}
function expireSaved(key: string, group: Group) {
	if (group.listeners.size || (group.latest && unsaved(group.latest))) return;
	window.clearTimeout(group.expiry);
	// 快速收起后，服务端快照可能尚未包含刚保存的草稿。
	group.expiry = window.setTimeout(() => {
		if (!group.listeners.size && drafts.get(key) === group) drafts.delete(key);
	}, 10000);
}
function publish(group: Group, edit: Edit) {
	group.latest = edit;
	for (const receive of group.listeners) receive(edit);
}
function sameAnswers(a: Answer[], b: Answer[]) {
	return (
		a.length === b.length &&
		a.every((answer, i) => {
			const other = b[i];
			return (
				!!other &&
				answer.decisionQuestionId === other.decisionQuestionId &&
				(answer.freeformText ?? "") === (other.freeformText ?? "") &&
				answer.selectedOptionIds.length === other.selectedOptionIds.length &&
				answer.selectedOptionIds.every((id) => other.selectedOptionIds.includes(id))
			);
		})
	);
}

function Answers({
	refreshing,
	item,
	disabled,
	onSubmit,
	onChange,
}: ItemProps & {
	refreshing: boolean;
	disabled: boolean;
	onSubmit: (answers: Answer[]) => void;
}) {
	const formId = useId();
	const draftKey = requestKey(item);
	const [edit, setEdit] = useState(() => drafts.get(draftKey)?.latest);
	const latest = useRef(item);
	latest.current = item;
	const writable = useRef(false);
	writable.current = !disabled && !refreshing && item.capabilities.includes("answer");
	const answers = edit?.answers ?? initialAnswers(item);
	const version = edit?.version ?? 0;
	const remote = item.draft?.answerDraftEditVersion ?? 0;
	const draftNotice =
		edit &&
		{
			dirty: "正在保存草稿",
			failed: "草稿暂未保存，请保留本页。",
			conflict: "其他页面有更新，提交前请核对。",
			saved: "已保存草稿",
			remote: "其他入口已更新草稿",
		}[edit.status];

	useEffect(() => {
		const group: Group = drafts.get(draftKey) ?? { listeners: new Set() };
		window.clearTimeout(group.expiry);
		drafts.set(draftKey, group);
		group.listeners.add(setEdit);
		setEdit(group.latest);
		return () => {
			group.listeners.delete(setEdit);
			expireSaved(draftKey, group);
		};
	}, [draftKey]);

	useEffect(() => {
		const group = drafts.get(draftKey);
		const local = group?.latest;
		if (!group || !remote || (local && remote < local.version)) return;
		const incoming = initialAnswers(item);
		if (local && (unsaved(local) || remote === local.version)) {
			if (!sameAnswers(incoming, local.answers)) {
				if (local.status !== "conflict") publish(group, { ...local, status: "conflict" });
				return;
			}
			if (remote === local.version && !unsaved(local)) return;
		}
		publish(group, {
			version: remote,
			answers: incoming,
			status: !local || remote === local.version ? "saved" : "remote",
		});
	}, [draftKey, item, remote]);

	useEffect(() => {
		if (!version || disabled || refreshing) return;
		// 同页另一表单可能在这个计时器触发前已收到结果，失败也不能由旧计时器立即重试。
		const scheduled = drafts.get(draftKey)?.latest;
		const save = async (leaving = false) => {
			const group = drafts.get(draftKey);
			const current = group?.latest;
			if (
				!group ||
				!current ||
				!writable.current ||
				(current !== scheduled && !(leaving && current.status === "failed")) ||
				current.version !== version ||
				group.saving === current ||
				(current.status !== "dirty" && current.status !== "failed") ||
				hasPendingSubmission(draftKey)
			)
				return;
			group.saving = current;
			const valid = () => drafts.get(draftKey) === group && group.latest === current;
			try {
				const client = await cockpitClient();
				if (!valid() || !writable.current || hasPendingSubmission(draftKey)) return;
				const saved = await client.saveDraft.mutate({
					...answerTarget(latest.current),
					answerDraftEditVersion: version,
					orderedQuestionAnswers: current.answers,
				});
				if (valid()) publish(group, { ...current, status: saved ? "saved" : "conflict" });
			} catch (error) {
				if (valid()) publish(group, { ...current, status: "failed" });
				if (accessLost(error)) await confirmAccess(error, onChange);
			} finally {
				if (group.saving === current) group.saving = undefined;
				expireSaved(draftKey, group);
			}
		};
		const timer = window.setTimeout(() => void save(), 450);
		const flush = () => {
			window.clearTimeout(timer);
			void save(true);
		};
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, [version, disabled, refreshing, draftKey, onChange]);

	function change(id: string, update: (answer: Answer) => Answer) {
		const group = drafts.get(draftKey);
		if (!group) return;
		const next = answers.map((a) => (a.decisionQuestionId === id ? update(a) : a));
		publish(group, { version: Math.max(Date.now(), version + 1, remote + 1), answers: next, status: "dirty" });
	}
	const complete = answers.length > 0 && answers.every((a) => a.freeformText?.trim() || a.selectedOptionIds.length);
	return (
		<div className="space-y-4">
			{item.orderedQuestions.map((q, index) => {
				const answer = answers[index];
				if (!answer) return null;
				return (
					<fieldset key={q.decisionQuestionId} disabled={disabled} className="space-y-2">
						<legend className="mb-1 text-sm font-semibold">{q.headerMarkdown ?? q.questionMarkdown}</legend>
						{q.headerMarkdown && <p>{q.questionMarkdown}</p>}
						{q.options.map((o) => (
							<label
								key={o.optionId}
								className="flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border border-border-bright px-3 py-2.5 hover:bg-surface-2 has-checked:border-accent has-checked:bg-accent/10"
							>
								<input
									className="mt-1 accent-accent"
									type={q.selectionMode === "multiple" ? "checkbox" : "radio"}
									name={`${formId}-${q.decisionQuestionId}`}
									checked={answer.selectedOptionIds.includes(o.optionId)}
									onChange={(e) => {
										const selected = e.currentTarget.checked;
										change(q.decisionQuestionId, (a) => ({
											...a,
											selectedOptionIds:
												q.selectionMode === "single"
													? [o.optionId]
													: selected
														? [...a.selectedOptionIds, o.optionId]
														: a.selectedOptionIds.filter((id) => id !== o.optionId),
										}));
									}}
								/>
								<span className="min-w-0">
									{o.label}
									{o.description && (
										<span className="mt-1 block text-xs text-text-secondary">{o.description}</span>
									)}
									{o.previewText && (
										<span className="mt-2 block whitespace-pre-wrap font-mono text-xs">{o.previewText}</span>
									)}
								</span>
							</label>
						))}
						{q.allowsFreeformAnswer && (
							<textarea
								className="w-full rounded-md border border-border-bright bg-surface-0 p-3 text-base"
								aria-label={`第 ${index + 1} 问回答`}
								placeholder="写下回答或补充说明"
								maxLength={32000}
								value={answer.freeformText ?? ""}
								onChange={(e) => {
									const text = e.currentTarget.value;
									change(q.decisionQuestionId, (a) => ({ ...a, freeformText: text || null }));
								}}
							/>
						)}
					</fieldset>
				);
			})}
			<div className="flex flex-wrap items-center gap-3">
				<Button
					variant="primary"
					className="min-h-11"
					disabled={!complete || disabled || refreshing}
					onClick={() => onSubmit(answers)}
					icon={<CheckCircle2 size={16} />}
				>
					提交回答
				</Button>
				<small role="status" className="text-text-secondary">
					{draftNotice}
				</small>
			</div>
		</div>
	);
}

function commentLink(item: CockpitItem, comment: CockpitItem["comments"][number]) {
	const params = new URLSearchParams({ view: "cockpit", rev: comment.revision });
	if (item.conflictId) params.set("conflict", item.conflictId);
	else {
		params.set("item", item.itemId);
		params.set("occ", comment.occurrenceId ?? item.occurrenceId);
	}
	if (comment.partId) params.set("part", comment.partId);
	return `${location.pathname}?${params}`;
}
const answerWarning = "这次回答已记下，但不能作为原话证据";
const commentWarning = "这条评论已记下，但不能作为原话证据";
function receiptNotice(receipt: CockpitReceipt, item: CockpitItem) {
	if (receipt.result === "cancelled") return "未受理，已取消";
	// 原生确答会更新处理版本。详情已经反映这次取代时，无需再播报原提交。
	if (
		receipt.kind === "answer" &&
		item.section === "handled" &&
		item.handling &&
		(receipt.result === "recorded" || item.handlingVersion !== receipt.handlingVersion)
	)
		return null;
	if (receipt.result === "superseded") {
		return receipt.missingInstanceId ? "已由终端确答取代，原提交不能作为原话证据" : "已由终端确答取代";
	}
	if (!receipt.missingInstanceId) return "已记录";
	if (receipt.kind === "comment") {
		return item.comments?.some((c) => c.recordId === receipt.recordId && c.missingInstanceId) ? null : commentWarning;
	}
	return item.missingInstanceId ? null : answerWarning;
}

export function CockpitActions({
	channel = "cockpit",
	expanded = true,
	refreshing = false,
	move,
	readonly,
	item,
	onChange,
	part,
	point,
	closePart,
}: ItemProps & {
	channel?: "cockpit" | "conversation";
	expanded?: boolean;
	refreshing?: boolean;
	move: (href: string) => void;
	readonly: boolean;
	part: string | null;
	point?: { x: number; y: number };
	closePart: () => void;
}) {
	const [mode, setMode] = useState<"hold" | "comment" | null>(null);
	const [text, setText] = useState("");
	const [time, setTime] = useState("");
	const editing = mode ?? (part ? "comment" : null);
	const compact = channel === "conversation";
	const answerRequest = useRequest(item, false, !readonly, onChange);
	const commentRequest = useRequest(item, true, !readonly && !compact, onChange);
	const request = editing === "comment" ? commentRequest : answerRequest;
	const { busy, notice } = request;
	const capabilities = item.capabilities ?? [];
	const [reply, setReply] = useState<CockpitItem["comments"][number]>();
	const selectedPart = item.evidence.find((e) => e.partId === (reply?.partId ?? part));
	const disabled = readonly || answerRequest.busy || !!answerRequest.pending;
	const commentDisabled = readonly || commentRequest.busy || !!commentRequest.pending;
	const body = {
		itemId: item.itemId,
		occurrenceId: item.occurrenceId,
		questionId: item.questionId ?? undefined,
		expectedRevision: item.revision,
		expectedHandlingVersion: item.handlingVersion,
		channel,
	};
	function finish(receipt?: CockpitReceipt) {
		if (!receipt) return;
		if (receipt.result !== "cancelled") {
			setMode(null);
			setReply(undefined);
			closePart();
			setText("");
		}
		onChange();
	}
	async function submit(action: CockpitAction) {
		if (!readonly) finish(await (action.kind === "comment" ? commentRequest : answerRequest).send(action));
	}
	const held = item.section === "held";
	function feedback(operation: typeof request) {
		const { notice, pending, busy } = operation;
		if (
			compact &&
			typeof notice !== "string" &&
			(notice.kind === "hold" || notice.kind === "resume" || notice.kind === "reschedule")
		)
			return null;
		const message = typeof notice === "string" ? notice : receiptNotice(notice, item);
		if (!message && !pending) return null;
		return (
			<div className="flex flex-wrap items-center gap-2 text-status-orange" role="status">
				{operation === commentRequest && pending ? "评论 · " : null}
				{message}
				{pending && !busy && (
					<>
						<Button disabled={readonly} onClick={async () => finish(await operation.check())}>
							核对回执
						</Button>
						<Button
							disabled={readonly}
							onClick={async () =>
								finish(await operation.send({ ...body, requestId: pending, kind: "cancelUnreceived" }))
							}
						>
							取消未受理请求
						</Button>
					</>
				)}
			</div>
		);
	}
	const answered =
		typeof answerRequest.notice !== "string" &&
		answerRequest.notice.kind === "answer" &&
		answerRequest.notice.result !== "cancelled";
	useEffect(() => {
		if (answered || item.section === "handled") drafts.delete(requestKey(item));
	}, [answered, item]);
	const answer = expanded && !answered && capabilities.includes("answer") && item.questionId && (
		<Answers
			key={requestKey(item)}
			onChange={onChange}
			refreshing={refreshing}
			item={item}
			disabled={disabled}
			onSubmit={(orderedQuestionAnswers) =>
				void submit({
					...body,
					questionId: item.questionId ?? "",
					requestId: crypto.randomUUID(),
					kind: "answer",
					orderedQuestionAnswers,
				})
			}
		/>
	);
	if (channel === "conversation")
		return (
			<div className="space-y-2">
				{answer}
				{feedback(answerRequest)}
			</div>
		);
	return (
		<section className="space-y-3">
			{held && item.revisitAt !== null && (
				<p className="font-semibold text-status-orange">
					{new Date(item.revisitAt).toLocaleString()}（{Intl.DateTimeFormat().resolvedOptions().timeZone}）再看
				</p>
			)}
			{answer}
			<div className="flex flex-wrap gap-2">
				{capabilities.includes("resume") && (
					<Button
						className="min-h-11"
						disabled={disabled}
						onClick={() => void submit({ ...body, requestId: crypto.randomUUID(), kind: "resume" })}
					>
						现在看
					</Button>
				)}
				{(capabilities.includes("hold") || capabilities.includes("reschedule")) && (
					<Button
						className="min-h-11"
						disabled={disabled}
						icon={<CalendarClock size={16} />}
						onClick={() => setMode("hold")}
					>
						{held ? "改时间" : "留中"}
					</Button>
				)}
				{capabilities.includes("acceptAsIs") && (
					<Button
						className="min-h-11"
						disabled={disabled}
						onClick={() => void submit({ ...body, requestId: crypto.randomUUID(), kind: "acceptAsIs" })}
					>
						就这样 · 本版不再提醒
					</Button>
				)}
				{capabilities.includes("comment") && (
					<Button
						className="min-h-11"
						disabled={commentDisabled}
						icon={<MessageSquarePlus size={16} />}
						onClick={() => setMode("comment")}
					>
						评论整件事
					</Button>
				)}
			</div>
			{item.missingInstanceId && !(typeof notice !== "string" && notice.result === "superseded") && (
				<p role="status" className="text-status-orange">
					{answerWarning}
				</p>
			)}
			{!editing && (
				<>
					{feedback(answerRequest)}
					{feedback(commentRequest)}
				</>
			)}
			{item.comments?.map((c) => (
				<div key={c.recordId} className="rounded-lg bg-surface-2 p-3">
					<p className="mb-1 text-xs text-text-secondary">
						{c.revision !== item.revision && c.occurrenceId ? (
							<a
								className="underline"
								href={commentLink(item, c)}
								onClick={(event) => {
									if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
									event.preventDefault();
									move(commentLink(item, c));
								}}
							>
								旧版 ·{" "}
							</a>
						) : null}
						{c.seenStatus && c.seenStatus !== item.sourceStatus ? `当时${c.seenStatus} · ` : null}
						{c.point && `图中 ${Math.round(c.point.x * 100)}%, ${Math.round(c.point.y * 100)}% · `}
						{c.partId && c.revision !== item.revision
							? "原件位置"
							: c.partId
								? (item.evidence.find((e) => e.partId === c.partId)?.label ?? "原位置不可用")
								: "整件事"}{" "}
						· 仅本机
					</p>
					{c.parentId && (
						<blockquote className="mb-1 line-clamp-2 border-l border-border-bright pl-2 text-xs text-text-secondary">
							回复 · {item.comments.find((x) => x.recordId === c.parentId)?.text ?? "原评论不可用"}
						</blockquote>
					)}
					<p className="whitespace-pre-wrap">{c.text}</p>
					{c.revision === item.revision &&
						c.occurrenceId === item.occurrenceId &&
						capabilities.includes("comment") && (
							<Button
								size="sm"
								variant="ghost"
								disabled={commentDisabled}
								onClick={() => {
									setReply(c);
									setMode("comment");
								}}
							>
								回复
							</Button>
						)}
					{c.missingInstanceId && <p className="text-xs text-status-orange">{commentWarning}</p>}
				</div>
			))}
			<Dialog
				open={!!editing}
				onOpenChange={(open) => {
					if (!open && !busy) {
						setMode(null);
						setReply(undefined);
						closePart();
					}
				}}
				contentAriaDescribedBy={undefined}
			>
				<DialogHeader title={editing === "hold" ? "什么时候再看？" : `评论 · ${selectedPart?.label ?? "整件事"}`} />
				<DialogBody className="space-y-4">
					<p className="line-clamp-3 text-sm text-text-secondary">
						{reply?.text ?? selectedPart?.text ?? item.headline}
					</p>
					{editing === "hold" ? (
						<>
							<input
								className="w-full rounded border border-border-bright bg-surface-0 p-3 text-base"
								type="datetime-local"
								aria-label="再看时间"
								value={time}
								onChange={(e) => setTime(e.currentTarget.value)}
							/>
							<p className="text-xs text-text-secondary">
								按本地时间，到期回到待决清单。留中不会批准或解除阻塞。
							</p>
							<Button
								variant="primary"
								disabled={disabled || !(Date.parse(time) > Date.now())}
								onClick={() =>
									void submit({
										...body,
										kind: held ? "reschedule" : "hold",
										requestId: crypto.randomUUID(),
										revisitAt: Date.parse(time),
										timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
									})
								}
							>
								确认留中
							</Button>
						</>
					) : (
						<>
							{point && (
								<p>
									标在图中 {Math.round(point.x * 100)}%, {Math.round(point.y * 100)}%
								</p>
							)}
							<textarea
								aria-label="评论内容"
								className="w-full rounded border border-border-bright bg-surface-0 p-3 text-base"
								rows={4}
								value={text}
								maxLength={12000}
								onChange={(e) => setText(e.currentTarget.value)}
							/>
							<Button
								variant="primary"
								disabled={commentDisabled || !text.trim()}
								onClick={() =>
									void submit({
										...body,
										kind: "comment",
										requestId: crypto.randomUUID(),
										text,
										partId: reply?.partId ?? part ?? undefined,
										parentId: reply?.recordId,
										historical: item.historical ? true : undefined,
										point,
									})
								}
							>
								保存评论 · 仅本机
							</Button>
						</>
					)}
					{feedback(request)}
				</DialogBody>
			</Dialog>
		</section>
	);
}
