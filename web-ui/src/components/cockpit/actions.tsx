import type {
	RuntimePendingUserDecisionQuestionAnswerDraft as Answer,
	CockpitAction,
	CockpitItem,
	CockpitReceipt,
} from "@runtime-contract";
import { CalendarClock, CheckCircle2, MessageSquarePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { cockpitClient } from "./entry";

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
function Answers({
	item,
	disabled,
	onSubmit,
}: {
	item: CockpitItem;
	disabled: boolean;
	onSubmit: (answers: Answer[]) => void;
}) {
	const [answers, setAnswers] = useState(() => initialAnswers(item));
	const [draftNotice, setDraftNotice] = useState("");
	const version = useRef(item.draft?.answerDraftEditVersion ?? 0);
	const dirty = useRef(false);
	const latest = useRef(item);
	latest.current = item;
	useEffect(() => {
		const edit = item.draft?.answerDraftEditVersion;
		if (edit && edit > version.current && !dirty.current) {
			version.current = edit;
			setAnswers(initialAnswers(item));
			setDraftNotice("其他入口已更新草稿");
		}
	}, [item]);
	useEffect(() => {
		if (!dirty.current || disabled) return;
		const editVersion = version.current;
		let active = true;
		let started = false;
		const save = async () => {
			if (started) return;
			started = true;
			try {
				const saved = await (await cockpitClient()).saveDraft.mutate({
					...answerTarget(latest.current),
					answerDraftEditVersion: editVersion,
					orderedQuestionAnswers: answers,
				});
				if (active) {
					dirty.current = !saved;
					setDraftNotice(saved ? "已保存草稿" : "其他页面有更新，提交前请核对。");
				}
			} catch {
				if (active) setDraftNotice("草稿暂未保存，请保留本页。");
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
	}, [answers, disabled]);
	function change(id: string, update: (answer: Answer) => Answer) {
		dirty.current = true;
		version.current = Math.max(Date.now(), version.current + 1);
		setDraftNotice("正在保存草稿");
		setAnswers((old) => old.map((a) => (a.decisionQuestionId === id ? update(a) : a)));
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
									name={q.decisionQuestionId}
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
					disabled={!complete || disabled}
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
		item.handlingVersion !== receipt.handlingVersion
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
	move,
	readonly,
	item,
	onChange,
	part,
	point,
	closePart,
}: ItemProps & {
	move: (href: string) => void;
	readonly: boolean;
	part: string | null;
	point?: { x: number; y: number };
	closePart: () => void;
}) {
	const [mode, setMode] = useState<"hold" | "comment" | null>(null);
	const [text, setText] = useState("");
	const [time, setTime] = useState("");
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<string | CockpitReceipt>("");
	const storageKey = `cockpit.request.${item.itemId}.${item.occurrenceId}.${item.revision}`;
	const [pending, setPending] = useState(() => sessionStorage.getItem(storageKey));
	useEffect(() => {
		let active = true;
		const id = sessionStorage.getItem(storageKey);
		if (!id) return;
		setNotice("正在核对上次提交");
		void cockpitClient()
			.then((client) => client.getHandlingResult.mutate({ itemId: item.itemId, requestId: id }))
			.then((receipt) => {
				if (!active) return;
				if (receipt) {
					sessionStorage.removeItem(storageKey);
					setPending(null);
					setNotice(receipt);
				} else setNotice("没有找到回执，请核对或取消未受理的请求。");
			})
			.catch(() => {
				if (active) setNotice("暂时无法核对上次请求");
			});
		return () => {
			active = false;
		};
	}, [storageKey, item.itemId]);
	const checking = useRef(false);
	const capabilities = item.capabilities ?? [];
	const [reply, setReply] = useState<CockpitItem["comments"][number]>();
	const selectedPart = item.evidence.find((e) => e.partId === (reply?.partId ?? part));
	const disabled = readonly || busy || !!pending;
	const body = {
		itemId: item.itemId,
		occurrenceId: item.occurrenceId,
		questionId: item.questionId ?? undefined,
		expectedRevision: item.revision,
		expectedHandlingVersion: item.handlingVersion,
		channel: "cockpit" as const,
	};
	function clear() {
		sessionStorage.removeItem(storageKey);
		setPending(null);
	}
	function finish(receipt: CockpitReceipt) {
		clear();
		setMode(null);
		setReply(undefined);
		closePart();
		setText("");
		setNotice(receipt);
		onChange();
	}
	async function check() {
		if (!pending || checking.current) return;
		checking.current = true;
		try {
			const result = await (await cockpitClient()).getHandlingResult.mutate({
				itemId: item.itemId,
				requestId: pending,
			});
			if (result) finish(result);
			else setNotice("尚未查到回执，请稍后核对，不要重复提交。");
		} catch {
			setNotice("暂时无法核对，原请求已保留。");
		} finally {
			checking.current = false;
		}
	}
	async function submit(action: CockpitAction) {
		if (disabled) return;
		setBusy(true);
		setNotice("");
		try {
			sessionStorage.setItem(storageKey, action.requestId);
			const receipt = await (await cockpitClient()).handleItem.mutate(action);
			finish(receipt);
		} catch (error) {
			const data = error instanceof Error && "data" in error ? error.data : null;
			if (
				data &&
				typeof data === "object" &&
				"code" in data &&
				["CONFLICT", "FORBIDDEN", "BAD_REQUEST"].includes(String(data.code))
			) {
				clear();
				setNotice(
					data.code === "BAD_REQUEST"
						? "内容或格式暂不支持，请核对后再提交。"
						: "事项已变化或操作不可用，请核对最新版。",
				);
				onChange();
			} else {
				setPending(action.requestId);
				setNotice("提交结果未知，请核对回执。");
			}
		} finally {
			setBusy(false);
		}
	}
	async function cancelUnreceived() {
		if (!pending || busy || readonly) return;
		setBusy(true);
		try {
			const receipt = await (await cockpitClient()).handleItem.mutate({
				...body,
				requestId: pending,
				kind: "cancelUnreceived",
			});
			if (receipt.result === "cancelled") {
				clear();
				setNotice("已取消未受理请求，可以重新操作。");
			} else finish(receipt);
		} catch {
			setNotice("仍待核对，不能取消已经受理的操作。");
		} finally {
			setBusy(false);
		}
	}
	const editing = mode ?? (part ? "comment" : null);
	const held = item.section === "held";
	const feedback = (
		<div className="flex flex-wrap items-center gap-2 text-status-orange" role="status">
			{typeof notice === "string" ? notice : receiptNotice(notice, item)}
			{pending && (
				<>
					<Button disabled={readonly || busy} onClick={() => void check()}>
						核对回执
					</Button>
					<Button disabled={readonly || busy} onClick={() => void cancelUnreceived()}>
						取消未受理请求
					</Button>
				</>
			)}
		</div>
	);
	return (
		<section className="space-y-3">
			{held && item.revisitAt !== null && (
				<p className="font-semibold text-status-orange">
					{new Date(item.revisitAt).toLocaleString()}（{Intl.DateTimeFormat().resolvedOptions().timeZone}）再看
				</p>
			)}
			{capabilities.includes("answer") && item.questionId && (
				<Answers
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
			)}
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
						disabled={disabled}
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
			{!editing && feedback}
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
								disabled={disabled}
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
					{feedback}
				</DialogBody>
			</Dialog>
		</section>
	);
}
