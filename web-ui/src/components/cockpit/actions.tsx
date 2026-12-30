import type {
	RuntimePendingUserDecisionQuestionAnswerDraft as Answer,
	CockpitAction,
	CockpitItem,
	CockpitReceipt,
} from "@runtime-contract";
import { CalendarClock, CheckCircle2, MessageSquarePlus } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { usePageActive } from "@/hooks/use-page-activity";
import { VoiceInput } from "@/voice/input";
import { editVoice, keyboardEdit, type VoiceSource } from "@/voice/source";
import { cockpitClient } from "./entry";
import { QuestionNote, QuestionOptions } from "./question";
import { accessLost, confirmAccess, hasPendingSubmission, type OnChange, requestKey, useRequest } from "./request";

type ItemProps = { item: CockpitItem & { owner?: string }; onChange: OnChange };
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
type Group = { latest?: Edit; saving?: Edit; started?: boolean; listeners: Set<(edit: Edit) => void>; expiry?: number };
const drafts = new Map<string, Group>();
type ReturnNote = { text: string; version: number; saved?: boolean; failed?: boolean };
const returnNotes = new Map<string, ReturnNote>();

export function clearAnswerDrafts() {
	for (const group of drafts.values()) window.clearTimeout(group.expiry);
	drafts.clear();
	returnNotes.clear();
}
function unsaved(edit: Edit) {
	return edit.status !== "saved" && edit.status !== "remote";
}
export function hasUnsavedAnswers() {
	return (
		Array.from(returnNotes.values()).some((n) => !n.saved) ||
		Array.from(drafts.values()).some((group) => group.latest && unsaved(group.latest))
	);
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
				JSON.stringify(answer.optionComments ?? []) === JSON.stringify(other.optionComments ?? []) &&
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
	controls,
	footer,
	onChange,
}: ItemProps & {
	refreshing: boolean;
	disabled: boolean;
	onSubmit: (answers: Answer[]) => void;
	controls?: (answers: Answer[]) => ReactNode;
	footer?: HTMLElement | null;
}) {
	const draftKey = requestKey(item);
	const [edit, setEdit] = useState(() => drafts.get(draftKey)?.latest);
	const latest = useRef(item);
	latest.current = item;
	const writable = useRef(false);
	writable.current = !disabled && !refreshing && item.capabilities.includes("answer");
	const answers = edit?.answers ?? initialAnswers(item);
	const version = edit?.version ?? 0;
	const protectEdit = item.capabilities.includes("protectEdit");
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
				const client = await cockpitClient(false, item.owner);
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
		// 首笔不等防抖。后续输入沿用原来的合并保存。
		const group = drafts.get(draftKey);
		const immediate = protectEdit && !remote && group && !group.started;
		if (immediate) group.started = true;
		const timer = immediate ? undefined : window.setTimeout(() => void save(), 450);
		if (immediate) void save();
		const flush = () => {
			window.clearTimeout(timer);
			void save(true);
		};
		window.addEventListener("pagehide", flush);
		return () => {
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, [version, disabled, refreshing, draftKey, onChange, item.owner, protectEdit, remote]);

	function change(id: string, update: (answer: Answer) => Answer) {
		const group = drafts.get(draftKey);
		if (!group) return;
		const next = answers.map((a) => (a.decisionQuestionId === id ? update(a) : a));
		publish(group, { version: Math.max(Date.now(), version + 1, remote + 1), answers: next, status: "dirty" });
	}
	const complete = answers.length > 0 && answers.every((a) => a.freeformText?.trim() || a.selectedOptionIds.length);
	const submit = (
		<Button
			variant="primary"
			className="ml-auto min-h-8 @min-[424px]:min-h-11 flex-1 px-2 @min-[424px]:flex-none @min-[560px]:px-4"
			disabled={!complete || disabled || refreshing}
			onClick={() => onSubmit(answers)}
			icon={
				<CheckCircle2
					className="hidden [@media(min-height:834px)]:@min-[345px]:@max-[424px]:block @min-[560px]:block"
					size={16}
				/>
			}
		>
			提交回答
		</Button>
	);
	const bar = (
		<div className="flex min-w-0 flex-wrap items-center gap-1 @min-[424px]:flex-nowrap [@media(max-height:833px)]:flex-nowrap [@media(max-height:833px)]:@max-[424px]:focus-within:flex-wrap! [@media(max-height:833px)]:@max-[424px]:[&>button]:min-h-11 [@media(max-height:833px)]:@max-[424px]:[&>button]:flex-none [@media(max-height:833px)]:@max-[424px]:[&>button]:px-1 [@media(max-height:833px)]:@max-[424px]:[&>button]:text-xs @min-[560px]:gap-2">
			{controls?.(answers)}
			{submit}
		</div>
	);
	return (
		<div className="@container min-w-0 space-y-3">
			{item.orderedQuestions.map((q, index) => {
				const answer = answers[index];
				return answer ? (
					<QuestionOptions
						key={q.decisionQuestionId}
						question={q}
						headline={item.headline}
						index={index}
						answer={answer}
						change={(update) => change(q.decisionQuestionId, update)}
						disabled={disabled}
					/>
				) : null;
			})}
			{draftNotice && (
				<p role="status" className="text-xs text-text-secondary">
					{draftNotice}
				</p>
			)}
			{footer ? createPortal(bar, footer) : bar}
		</div>
	);
}

function commentLink(item: CockpitItem & { owner?: string }, comment: CockpitItem["comments"][number]) {
	const params = new URLSearchParams({ view: "cockpit", rev: comment.revision });
	if (item.owner) params.set("owner", item.owner);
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
		["answer", "returnQuestion", "noOpinion"].includes(receipt.kind) &&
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
	footer,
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
	footer?: HTMLElement | null;
	expanded?: boolean;
	refreshing?: boolean;
	move: (href: string) => void;
	readonly: boolean;
	part: string | null;
	point?: { x: number; y: number };
	closePart: () => void;
}) {
	const [mode, setMode] = useState<"hold" | "comment" | null>(null);
	const commentField = useRef<HTMLTextAreaElement>(null);
	const [comments, setComments] = useState<
		Record<string, { text: string; voiceInput?: VoiceSource; keyboardOnly?: boolean }>
	>({});
	const [time, setTime] = useState("");
	const editing = mode ?? (part ? "comment" : null);
	const compact = channel === "conversation";
	const answerRequest = useRequest(item, false, !readonly, onChange);
	const commentRequest = useRequest(item, true, !readonly && !compact, onChange);
	const request = editing === "comment" ? commentRequest : answerRequest;
	const { busy, notice } = request;
	const capabilities = item.capabilities ?? [];
	const [reply, setReply] = useState<CockpitItem["comments"][number]>();
	const commentKey = JSON.stringify([requestKey(item), reply?.recordId, part, point?.x, point?.y]);
	const { text, voiceInput } = comments[commentKey] ?? { text: "" };
	function editComment(next: string, original?: string, typed = true) {
		setComments((current) => {
			const previous = current[commentKey];
			return {
				...current,
				[commentKey]: {
					text: next,
					keyboardOnly:
						typed && !original && !previous?.voiceInput && (!previous?.text.trim() || previous.keyboardOnly),
					voiceInput: editVoice(
						previous?.voiceInput,
						previous?.text ?? "",
						next,
						original,
						typed,
						48000,
						previous?.keyboardOnly,
					),
				},
			};
		});
	}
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
	const submittedComment = useRef<{ requestId: string; key: string; draft: (typeof comments)[string] | undefined }>(
		undefined,
	);
	function finish(receipt?: CockpitReceipt) {
		const sent = submittedComment.current;
		if (!receipt) return;
		if (receipt.result !== "cancelled") {
			setMode(null);
			setReply(undefined);
			closePart();
			if (receipt.kind === "comment" && sent && sent.requestId === receipt.requestId)
				setComments((current) => {
					if (current[sent.key] !== sent.draft) return current;
					const next = { ...current };
					delete next[sent.key];
					return next;
				});
		}
		onChange();
	}
	async function submit(action: CockpitAction) {
		if (!readonly && action.kind === "comment")
			submittedComment.current = { requestId: action.requestId, key: commentKey, draft: comments[commentKey] };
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
		["answer", "returnQuestion", "noOpinion"].includes(answerRequest.notice.kind) &&
		answerRequest.notice.result !== "cancelled";
	const key = requestKey(item);
	const [note, setNote] = useState<ReturnNote>(() => returnNotes.get(key) ?? { text: "", version: 0 });
	const remoteNote = item.draft?.returnNote;
	const displayedNote = remoteNote && remoteNote.version > note.version && !note.failed ? remoteNote : note;
	function editNote(text: string) {
		const next: ReturnNote = { text, version: Math.max(Date.now(), displayedNote.version + 1) };
		setNote(next);
		if (!capabilities.includes("protectEdit")) return;
		returnNotes.set(key, next);
		// 切换事项不取消最后一笔，答卷和标注分别保存。成功后只短暂保留等待下一次快照。
		async function save() {
			if (returnNotes.get(key) !== next) return;
			try {
				const client = await cockpitClient(false, item.owner);
				if (returnNotes.get(key) !== next) return;
				const saved = await client.saveDraft.mutate({
					...answerTarget(item),
					returnNote: text,
					answerDraftEditVersion: next.version,
					orderedQuestionAnswers: [],
				});
				if (!saved) throw new Error("标注已有更新");
				if (returnNotes.get(key) !== next) return;
				const done = { ...next, saved: true };
				returnNotes.set(key, done);
				setNote(done);
				window.setTimeout(() => {
					if (returnNotes.get(key) === done) returnNotes.delete(key);
				}, 10000);
			} catch (error) {
				if (returnNotes.get(key) !== next) return;
				const failed = { ...next, failed: true };
				returnNotes.set(key, failed);
				setNote(failed);
				if (accessLost(error)) await confirmAccess(error, onChange);
			}
		}
		if (!displayedNote.text || !text) void save();
		else window.setTimeout(() => void save(), 450);
	}
	useEffect(() => {
		if (answered || (item.section === "handled" && !item.capabilities.includes("resume"))) {
			drafts.delete(key);
			returnNotes.delete(key);
			setNote({ text: "", version: 0 });
		}
	}, [answered, item, key]);
	// 只在支持的提问端占位。聚焦、输入法组字和退回标注都早于答卷保存，不能用空答卷覆盖已有草稿。
	const pageActive = usePageActive();
	const [answerFocused, setAnswerFocused] = useState(false);
	const protect =
		!readonly &&
		capabilities.includes("protectEdit") &&
		!item.draft?.orderedQuestionAnswers.length &&
		!remoteNote?.text;
	const filling = answerFocused || (!!displayedNote.text && !note.saved);
	const { itemId, occurrenceId, revision, questionId, owner } = item;
	useEffect(() => {
		if (!pageActive || !protect || !filling || !questionId) return;
		let active = true;
		async function reserve() {
			try {
				const client = await cockpitClient(false, owner);
				if (active)
					await client.saveDraft.mutate({
						itemId,
						occurrenceId,
						revision,
						questionId: questionId ?? undefined,
						editing: true,
						answerDraftEditVersion: 0,
						orderedQuestionAnswers: [],
					});
			} catch (error) {
				if (active && accessLost(error)) await confirmAccess(error, onChange);
			}
		}
		void reserve();
		const timer = window.setInterval(() => void reserve(), 30000);
		return () => {
			active = false;
			window.clearInterval(timer);
		};
	}, [pageActive, protect, filling, itemId, occurrenceId, revision, questionId, owner, onChange]);
	const editEvents = protect
		? {
				onFocusCapture: (e: React.FocusEvent) =>
					setAnswerFocused(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement),
				onBlurCapture: () => setAnswerFocused(false),
			}
		: {};
	const annotation = !compact && capabilities.includes("returnQuestion") && item.questionId && (
		<QuestionNote
			item={item}
			value={displayedNote.text}
			setValue={editNote}
			disabled={disabled || refreshing}
			send={(decisionQuestionId, text) =>
				void submit({
					...body,
					kind: "returnQuestion",
					decisionQuestionId,
					text,
					questionId: item.questionId ?? "",
					requestId: crypto.randomUUID(),
				})
			}
		/>
	);
	const later = (capabilities.includes("hold") || capabilities.includes("reschedule")) && (
		<Button
			className="min-h-8 @min-[424px]:min-h-11 flex-1 px-1.5 @min-[424px]:flex-none @min-[560px]:px-3"
			disabled={disabled}
			icon={
				<CalendarClock
					className="hidden [@media(min-height:834px)]:@min-[345px]:@max-[424px]:block @min-[560px]:block"
					size={16}
				/>
			}
			onClick={() => setMode("hold")}
		>
			{held ? "改时间" : "稍后再定"}
		</Button>
	);
	const controls = (answers: Answer[]) =>
		compact ? null : (
			<>
				{annotation && (
					<div className="flex min-w-0 basis-full @min-[424px]:flex-1 [@media(max-height:833px)]:flex-1 @max-[424px]:focus-within:basis-full!">
						{annotation}
					</div>
				)}
				{later}
				{capabilities.includes("noOpinion") && (
					<Button
						aria-label="保留中立，你们定"
						className="min-h-8 @min-[424px]:min-h-11 flex-[1.22] px-1 @min-[424px]:flex-none @min-[560px]:px-3"
						title={
							answers.some((a) => a.selectedOptionIds.length || a.freeformText?.trim())
								? "请先清除选择和自由回答，选项评论将一并送出"
								: "不代表授权，由提问方按推荐处理并说明"
						}
						disabled={
							disabled || refreshing || answers.some((a) => a.selectedOptionIds.length || a.freeformText?.trim())
						}
						onClick={() =>
							void submit({
								...body,
								kind: "noOpinion",
								questionId: item.questionId ?? "",
								optionComments: answers[0]?.optionComments,
								requestId: crypto.randomUUID(),
							})
						}
					>
						保留中立<span className="[@media(max-height:833px)]:@max-[424px]:sr-only">，你们定</span>
					</Button>
				)}
			</>
		);
	const answer = expanded && !answered && capabilities.includes("answer") && item.questionId && (
		<Answers
			key={requestKey(item)}
			footer={footer}
			controls={controls}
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
			<div className="space-y-2" {...editEvents}>
				{answer}
				{feedback(answerRequest)}
			</div>
		);
	return (
		<section className="space-y-3" {...editEvents}>
			{note.failed && annotation && (
				<p role="alert" className="text-status-orange">
					退回标注未保存，请保留本页并核对。
				</p>
			)}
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
						{item.section === "handled" ? "重新打开" : "现在看"}
					</Button>
				)}
				{!answer && !answered && later}
				{!answer && !answered && annotation}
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
						variant="ghost"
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
						· {item.owner ? "仅所属设备" : "仅本机"}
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
				open={pageActive && !!editing}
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
								按本地时间，到期回到待决清单。稍后再定不会批准或解除阻塞。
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
								确认稍后再定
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
								key={commentKey}
								ref={commentField}
								aria-label="评论内容"
								className="w-full rounded border border-border-bright bg-surface-0 p-3 text-base"
								rows={4}
								value={text}
								maxLength={12000}
								onChange={(e) => editComment(e.currentTarget.value, undefined, keyboardEdit(e.nativeEvent))}
							/>
							<VoiceInput
								target={commentKey}
								value={text}
								originalLength={voiceInput?.original.length}
								workspaceId={item.owner ? null : item.workspaceId}
								taskId={item.taskId}
								purpose="cockpit_comment"
								textarea={commentField}
								disabled={commentDisabled}
								onChange={editComment}
							/>
							<Button
								variant="primary"
								disabled={commentDisabled || !text.trim()}
								onClick={() =>
									void submit({
										...body,
										kind: "comment",
										...(voiceInput && !item.owner ? { voiceInput } : {}),
										requestId: crypto.randomUUID(),
										text,
										partId: reply?.partId ?? part ?? undefined,
										parentId: reply?.recordId,
										historical: item.historical ? true : undefined,
										point,
									})
								}
							>
								保存评论 · {item.owner ? "仅所属设备" : "仅本机"}
							</Button>
						</>
					)}
					{feedback(request)}
				</DialogBody>
			</Dialog>
		</section>
	);
}
