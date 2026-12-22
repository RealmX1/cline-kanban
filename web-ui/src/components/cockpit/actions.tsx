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
import { hasPendingSubmission, requestKey, useRequest } from "./request";

type ItemProps = { item: CockpitItem; onChange: () => void };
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
// 同页多个答卷共享最新的编辑内容，只有最后一次编辑所在的表单负责防抖保存。
type Edit = { version: number; answers: Answer[]; unsaved: boolean };
type Group = { latest?: Edit; listeners: Set<(edit: Edit) => void>; expiry?: number };
const drafts = new Map<string, Group>();
function Answers({
	refreshing,
	item,
	disabled,
	onSubmit,
}: {
	item: CockpitItem;
	refreshing: boolean;
	disabled: boolean;
	onSubmit: (answers: Answer[]) => void;
}) {
	// 同一问题可以同时出现在详情和对话。单选按钮按表单分组，不能互相取消。
	const formId = useId();
	const draftKey = requestKey(item);
	const [answers, setAnswers] = useState(() => drafts.get(draftKey)?.latest?.answers ?? initialAnswers(item));
	const [draftNotice, setDraftNotice] = useState("");
	const version = useRef(drafts.get(draftKey)?.latest?.version ?? item.draft?.answerDraftEditVersion ?? 0);
	const dirty = useRef(false);
	const latest = useRef(item);
	latest.current = item;
	useEffect(() => {
		const group: Group = drafts.get(draftKey) ?? { listeners: new Set() };
		window.clearTimeout(group.expiry);
		drafts.set(draftKey, group);
		const receive = (edit: Edit) => {
			if (version.current >= edit.version) return;
			dirty.current = false;
			version.current = edit.version;
			setAnswers(edit.answers);
			setDraftNotice("已同步本页另一处的编辑");
		};
		group.listeners.add(receive);
		return () => {
			group.listeners.delete(receive);
			if (group.listeners.size) return;
			if (!group.latest || hasPendingSubmission(draftKey)) {
				drafts.delete(draftKey);
				return;
			}
			// 快速折起再展开时，写回或运行时快照可能还没跟上。只在本页短暂保留同一修订。
			group.expiry = window.setTimeout(() => {
				if (!group.listeners.size && drafts.get(draftKey) === group) drafts.delete(draftKey);
			}, 10000);
		};
	}, [draftKey]);
	useEffect(() => {
		const edit = item.draft?.answerDraftEditVersion;
		if (edit && edit > version.current) {
			if (dirty.current || drafts.get(draftKey)?.latest?.unsaved) {
				setDraftNotice("其他页面有更新，提交前请核对。");
				return;
			}
			version.current = edit;
			const group = drafts.get(draftKey);
			if (group) group.latest = undefined;
			setAnswers(initialAnswers(item));
			setDraftNotice("其他入口已更新草稿");
		}
	}, [item, draftKey]);
	useEffect(() => {
		if (!dirty.current || disabled) return;
		const editVersion = version.current;
		let active = true;
		let started = false;
		const save = async () => {
			if (started || hasPendingSubmission(draftKey)) return;
			started = true;
			try {
				const client = await cockpitClient();
				if (hasPendingSubmission(draftKey) || version.current !== editVersion) return;
				const saved = await client.saveDraft.mutate({
					...answerTarget(latest.current),
					answerDraftEditVersion: editVersion,
					orderedQuestionAnswers: answers,
				});
				const local = drafts.get(draftKey)?.latest;
				if (local?.version === editVersion) local.unsaved = !saved;
				if (active && version.current === editVersion) {
					dirty.current = !saved;
					setDraftNotice(saved ? "已保存草稿" : "其他页面有更新，提交前请核对。");
				}
			} catch {
				if (active && version.current === editVersion) setDraftNotice("草稿暂未保存，请保留本页。");
			}
		};
		const timer = window.setTimeout(() => void save(), 450);
		const flush = () => {
			if (dirty.current && version.current === editVersion) {
				window.clearTimeout(timer);
				void save();
			}
		};
		window.addEventListener("pagehide", flush);
		return () => {
			active = false;
			window.removeEventListener("pagehide", flush);
			window.clearTimeout(timer);
			if (dirty.current && version.current === editVersion && latest.current.capabilities.includes("answer"))
				void save();
		};
	}, [answers, disabled, draftKey]);
	function change(id: string, update: (answer: Answer) => Answer) {
		dirty.current = true;
		version.current = Math.max(Date.now(), version.current + 1);
		setDraftNotice("正在保存草稿");
		const next = answers.map((a) => (a.decisionQuestionId === id ? update(a) : a));
		setAnswers(next);
		const group = drafts.get(draftKey);
		if (group) {
			const edit = { version: version.current, answers: next, unsaved: true };
			group.latest = edit;
			for (const receive of group.listeners) receive(edit);
		}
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
					onClick={() => {
						dirty.current = false;
						onSubmit(answers);
					}}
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
	const disabled = readonly || busy || !!request.pending;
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
	const answer = expanded && !answered && capabilities.includes("answer") && item.questionId && (
		<Answers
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
								disabled={disabled || !text.trim()}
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
