import type { ConversationService, DraftHistory } from "@chief-conversation";
import {
	ArrowUp,
	BookOpenText,
	CircleDot,
	CornerDownLeft,
	History,
	LoaderCircle,
	Orbit,
	Quote,
	Search,
	Square,
	X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../components/ui/cn";

type HostingStatus = { host: string; change: string; targets: { board: string; ready: boolean; recovery?: string }[] };
type Snapshot = Awaited<ReturnType<ConversationService["snapshot"]>> & { hosting?: HostingStatus | null };
interface QuoteResult {
	id: string;
	text: string;
	at: string | null;
	source: string;
}
type Pending = {
	draftHistory?: DraftHistory;
	inputId: string;
	text: string;
	inputEvidence: "typed" | "pasted" | "template" | "mixed" | "ime" | "unknown";
};
const pendingKey = "chief-preview-pending";
class RejectedInput extends Error {}
const legacyKey = "chief-preview-draft";
const draftKey = "chief-preview-draft-v2";
type Draft = { text: string; history?: DraftHistory; usedIme?: boolean };

function emptyDraft(): Draft {
	return { text: "", history: { edits: 0, pasted: false, dropped: false, programmatic: false } };
}

function readDraft(): Draft {
	for (const store of [sessionStorage, localStorage]) {
		const raw = store.getItem(draftKey);
		if (raw) {
			try {
				const draft = JSON.parse(raw);
				if (typeof draft?.text === "string") {
					if (!draft.text) return emptyDraft();
					const h = draft.history;
					if (
						h &&
						Number.isSafeInteger(h.edits) &&
						h.edits > 0 &&
						typeof h.pasted === "boolean" &&
						typeof h.dropped === "boolean" &&
						typeof h.programmatic === "boolean"
					)
						return {
							text: draft.text,
							history: { edits: h.edits, pasted: h.pasted, dropped: h.dropped, programmatic: h.programmatic },
							usedIme: draft.usedIme === true,
						};
					return { text: draft.text };
				}
			} catch {
				/* 无法还原撰写来源时保留旧文字，不凭推断升级。 */
			}
		}
		const legacy = store.getItem(legacyKey);
		if (legacy !== null) return legacy ? { text: legacy } : emptyDraft();
	}
	return emptyDraft();
}

function saveDraft(draft: Draft) {
	const raw = JSON.stringify(draft);
	for (const store of [sessionStorage, localStorage]) {
		store.setItem(draftKey, raw);
		store.removeItem(legacyKey);
	}
}

function inputSource({ history, usedIme }: Draft): Pending["inputEvidence"] {
	if (!history) return "unknown";
	if (history.pasted || history.dropped) return history.edits === 1 && history.pasted ? "pasted" : "mixed";
	if (history.programmatic) return history.edits === 1 ? "template" : "mixed";
	return usedIme ? "ime" : "typed";
}

const keyboardEdits = new Set([
	"insertText",
	"insertLineBreak",
	"insertParagraph",
	"insertCompositionText",
	"insertFromComposition",
	"insertFromDictation",
]);
type Transfer = "paste" | "drop";

function updateDraft(previous: Draft, value: string, inputType: string, transfer?: Transfer): Draft {
	if (!value) return emptyDraft();
	// 浏览器的撤销栈可能越过清空、切换和发送边界，不能用当前记录替历史内容作证。
	const history = previous.history;
	if (!history || inputType === "historyUndo" || inputType === "historyRedo") return { text: value };
	const paste = transfer === "paste" || inputType.startsWith("insertFromPaste") || inputType === "insertFromYank";
	const drop = transfer === "drop" || inputType === "insertFromDrop";
	const keyboard = keyboardEdits.has(inputType) || inputType.startsWith("delete");
	if (!keyboard && !paste && !drop && inputType !== "programmatic") return { text: value };
	return {
		text: value,
		usedIme: previous.usedIme || inputType === "insertCompositionText" || inputType === "insertFromComposition",
		history: {
			edits: history.edits + 1,
			pasted: history.pasted || paste,
			dropped: history.dropped || drop,
			programmatic: history.programmatic || inputType === "programmatic",
		},
	};
}

async function request<T>(body: object): Promise<T> {
	const response = await fetch("/api", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"X-Page-Nonce": document.querySelector<HTMLMetaElement>('meta[name="page-nonce"]')?.content ?? "",
		},
		body: JSON.stringify(body),
	});
	const result = await response.json();
	if (!response.ok) {
		if (response.status >= 400 && response.status < 500) throw new RejectedInput(String(result));
		throw new Error("暂时无法读取");
	}
	return result;
}
function clock(date: string | number) {
	return new Date(date).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

function Context({ opening, onClose }: { opening: Snapshot["opening"]; onClose: () => void }) {
	const [query, setQuery] = useState("");
	const [matches, setMatches] = useState<QuoteResult[] | null>(null);
	const [error, setError] = useState(false);
	useEffect(() => {
		let current = true;
		const timer = setTimeout(() => {
			void request<QuoteResult[]>({ action: "search", text: query.trim() })
				.then((list) => {
					if (current) {
						setMatches(list);
						setError(false);
					}
				})
				.catch(() => {
					if (current) setError(true);
				});
		}, 150);
		return () => {
			current = false;
			clearTimeout(timer);
		};
	}, [query, opening.asOf]);
	return (
		<aside className="flex h-full min-h-0 flex-col overflow-y-auto border-l border-border bg-surface-1 px-6 pb-7 text-sm">
			<div className="flex items-center gap-2 py-6 text-base font-semibold">
				<BookOpenText className="text-orange-300" size={18} />
				开场记录
				<button type="button" className="ml-auto p-1 lg:hidden" aria-label="关闭记录" onClick={onClose}>
					<X size={19} />
				</button>
			</div>
			<div className="space-y-5 border-b border-border pb-6">
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">长期 · 目标和偏好</h3>
					<p>{opening.longTerm}</p>
				</section>
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">中期 · 最近决定</h3>
					{opening.decisions.map((d) => (
						<div key={d.reference} className="rounded-xl border border-orange-300/20 bg-orange-300/5 p-4">
							<Quote size={16} className="mb-3 text-orange-300" />
							<p className="leading-6">{d.quote}</p>
							<details className="mt-3 text-xs text-text-secondary">
								<summary className="cursor-pointer text-orange-200">
									{d.reference} · {d.date} · {d.status}
								</summary>
								<p className="mt-2 break-all leading-5">{d.source}</p>
							</details>
						</div>
					))}
					{!opening.decisions.length && <span>暂无可引用的决定</span>}
				</section>
				<section>
					<h3 className="mb-2 text-xs text-text-secondary">短期 · 截至 {clock(opening.asOf)}</h3>
					<p>{opening.shortTerm}</p>
				</section>
			</div>
			<div className="flex items-center gap-2 pt-6 pb-3 font-medium">
				<History size={17} />
				找回原话
			</div>
			<label className="flex shrink-0 items-center gap-2 rounded-lg border border-border-bright bg-surface-0 px-3 py-2 focus-within:border-orange-300">
				<Search size={16} className="text-text-secondary" />
				<input
					className="w-full min-w-0 bg-transparent outline-none"
					aria-label="搜索原话"
					value={query}
					maxLength={256}
					placeholder="搜索体验记录"
					onChange={(e) => setQuery(e.target.value)}
				/>
			</label>
			<div className="pt-2">
				{error ? (
					<p className="mt-3 text-orange-200">记录暂不可读</p>
				) : (
					matches?.map((m) => (
						<div key={m.id} className="border-b border-border py-3 last:border-0">
							<p className="whitespace-pre-wrap break-words leading-6" title={`${m.source} · ${m.id}`}>
								{m.text}
							</p>
							<p className="mt-1 text-xs text-text-secondary">
								{m.at ? new Date(m.at).toLocaleString("zh-CN", { timeZoneName: "short" }) : "时间未知"}
							</p>
						</div>
					))
				)}
				{!error && matches?.length === 0 && <p className="mt-3 text-text-secondary">本次体验记录中没有匹配项</p>}
			</div>
			{opening.gaps.map((g) => (
				<p key={g} className="mt-4 text-xs leading-5 text-text-secondary">
					{g}
				</p>
			))}
		</aside>
	);
}

function HostSelector({ status, refresh }: { status: HostingStatus; refresh: () => Promise<void> }) {
	const [pending, setPending] = useState(false);
	const [failed, setFailed] = useState(false);
	const next = status.host === "本机" ? "候补机" : "本机";
	const blocked = status.targets.filter((t) => !t.ready);
	async function rotate(reclaim?: HostingStatus["targets"][number]) {
		if (reclaim && !window.confirm(`确认吊销${reclaim.board}当前的主持凭证，将主持权交给${status.host}？`)) return;
		setPending(true);
		try {
			const result = await request<HostingStatus>(
				reclaim
					? { action: "reclaim", change: status.change, board: reclaim.board, recovery: reclaim.recovery }
					: blocked.length
						? { action: "retryHosting", change: status.change }
						: { action: "switchHost", change: status.change, host: next },
			);
			setFailed(result.targets.some((t) => !t.ready));
		} catch {
			setFailed(true);
		} finally {
			await refresh();
			setPending(false);
		}
	}
	return (
		<details className="relative shrink-0 text-xs">
			<summary
				className={cn(
					"cursor-pointer rounded-lg border border-border-bright px-2 py-1.5",
					blocked.length ? "text-orange-200" : "text-text-secondary",
				)}
			>
				{blocked.length ? "换任待核对" : `${status.host}主持`}
			</summary>
			<section className="fixed left-3 z-20 mt-2 w-56 sm:absolute sm:right-0 sm:left-auto space-y-3 rounded-xl border border-border-bright bg-surface-1 p-4 shadow-xl">
				<h2 className="font-semibold">隔离体验 · {status.host}</h2>
				{status.targets.map((t) => (
					<p key={t.board} className={t.ready ? "text-text-secondary" : "text-orange-200"}>
						{t.board} · {t.ready ? "已确认" : "未确认，暂停写入"}
					</p>
				))}
				<button
					className="rounded-lg border border-border-bright px-3 py-2 text-orange-200"
					disabled={pending}
					type="button"
					onClick={() => void rotate()}
				>
					{blocked.length ? "重试确认" : `切换到${next}`}
				</button>
				{blocked
					.filter((t) => t.recovery)
					.map((t) => (
						<button
							key={t.board}
							type="button"
							disabled={pending}
							className="block text-orange-200"
							onClick={() => void rotate(t)}
						>
							重新接管{t.board}
						</button>
					))}
				{failed && <p role="alert">操作未确认，请核对各台状态</p>}
			</section>
		</details>
	);
}

export function ConversationPanel() {
	const [state, setState] = useState<Snapshot>();
	const [expired, setExpired] = useState(false);
	const [notFound, setNotFound] = useState(false);
	const [online, setOnline] = useState(false);
	const [open, setOpen] = useState(false);
	const [draft, setDraft] = useState(readDraft);
	const { text } = draft;
	const [unconfirmed, setUnconfirmed] = useState(() => sessionStorage.getItem(pendingKey));
	const [posting, setPosting] = useState(false);
	const [error, setError] = useState("");
	const currentDraft = useRef(draft);
	const transfer = useRef<{ kind: Transfer } | null>(null);
	const ime = useRef(false);
	const bottom = useRef<HTMLDivElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const serial = useRef(0);
	const inFlight = useRef(false);
	const confirmDraft = useCallback((sent: string) => {
		sessionStorage.removeItem(pendingKey);
		setUnconfirmed(null);
		if (currentDraft.current.text !== sent) return;
		for (const store of [sessionStorage, localStorage]) {
			const raw = store.getItem(draftKey);
			if (raw) {
				try {
					if (JSON.parse(raw)?.text === sent) store.removeItem(draftKey);
				} catch {
					/* 保留读不出的另一份草稿。 */
				}
			}
			if (store.getItem(legacyKey) === sent) store.removeItem(legacyKey);
		}
		transfer.current = null;
		ime.current = false;
		currentDraft.current = emptyDraft();
		setDraft(currentDraft.current);
	}, []);
	const refresh = useCallback(async () => {
		const generation = ++serial.current;
		try {
			const expected = sessionStorage.getItem(pendingKey);
			const data = await request<Snapshot>({ action: "snapshot", inputId: expected ?? undefined });
			if (generation === serial.current) {
				const prior = sessionStorage.getItem(pendingKey);
				setNotFound(!inFlight.current && !!prior && expected === prior && data.inputStatus === "not_found");
				const accepted = prior ? data.messages.find((m) => m.inputId === prior) : undefined;
				if (accepted) {
					confirmDraft(accepted.text);
					setError("");
				}
				setState(data);
				setOnline(true);
			}
		} catch {
			if (generation === serial.current) {
				setOnline(false);
				setNotFound(false);
			}
		}
	}, [confirmDraft]);
	useEffect(() => {
		const events = new EventSource("/events");
		events.onmessage = () => void refresh();
		events.onerror = () => {
			++serial.current;
			setNotFound(false);
			setOnline(false);
			if (events.readyState === EventSource.CLOSED) setExpired(true);
		};
		return () => events.close();
	}, [refresh]);
	const current = state?.messages.at(-1);
	const busy = current?.inputStatus === "received" || current?.inputStatus === "running";
	useEffect(() => {
		if (state?.cursor) bottom.current?.scrollIntoView({ block: "end" });
	}, [state?.cursor]);
	function markTransfer(kind: Transfer, data: DataTransfer | undefined) {
		if (
			posting ||
			unconfirmed ||
			!data ||
			!["text/plain", "text/uri-list", "text/html"].some((type) => data.getData(type))
		)
			return;
		// 同一次默认插入以外的事件（例如取消、非文字拖放）不计入下次输入。
		const pending = { kind };
		transfer.current = pending;
		setTimeout(() => {
			if (transfer.current === pending) transfer.current = null;
		}, 0);
	}
	function edit(value: string, inputType = "programmatic") {
		if (!value || inputType === "programmatic") ime.current = false;
		const next = updateDraft(currentDraft.current, value, inputType, transfer.current?.kind);
		transfer.current = null;
		currentDraft.current = next;
		saveDraft(next);
		setDraft(next);
	}
	async function send() {
		const draftToSend = currentDraft.current;
		if (
			sessionStorage.getItem(pendingKey) ||
			posting ||
			!online ||
			!state?.writable ||
			busy ||
			!draftToSend.text.trim()
		)
			return;
		const input: Pending = {
			inputId: crypto.randomUUID(),
			text: draftToSend.text,
			inputEvidence: inputSource(draftToSend),
			draftHistory: draftToSend.history,
		};
		setError("");
		inFlight.current = true;
		setNotFound(false);
		setPosting(true);
		sessionStorage.setItem(pendingKey, input.inputId);
		setUnconfirmed(input.inputId);
		try {
			await request<Snapshot>({ action: "send", input });
			confirmDraft(input.text);
		} catch (reason) {
			const result = await request<Snapshot>({ action: "snapshot", inputId: input.inputId }).catch(() => null);
			if (result?.messages.some((m) => m.inputId === input.inputId)) confirmDraft(input.text);
			else if (reason instanceof RejectedInput) {
				sessionStorage.removeItem(pendingKey);
				setUnconfirmed(null);
				setError(reason.message);
			}
		} finally {
			inFlight.current = false;
			setNotFound(false);
			setPosting(false);
			void refresh();
		}
	}
	async function stop() {
		if (!current) return;
		try {
			const after = await request<Snapshot>({ action: "stop", inputId: current.inputId, turnId: current.turnId });
			if (!["interrupted", "interrupted_before_start", "completed"].includes(after.inputStatus))
				setError("未确认停止，请核对本轮结果");
		} catch {
			setError("停止请求未确认，请核对当前回合");
		}
		void refresh();
	}
	return (
		<div className="relative flex h-dvh overflow-hidden bg-surface-0 text-text-primary">
			<main className="mx-auto flex min-w-0 flex-1 flex-col">
				<header className="flex h-16 shrink-0 items-center gap-2 border-b border-border px-3 sm:gap-3 sm:px-8">
					<Orbit className="text-orange-300" strokeWidth={1.6} size={23} />
					<h1 className="font-semibold tracking-tight">Chief of Staff</h1>
					<span className="hidden rounded-full border border-border-bright px-2.5 py-1 text-xs text-text-secondary sm:inline">
						隔离体验
					</span>
					{state?.hosting && <HostSelector status={state.hosting} refresh={refresh} />}
					<span className="ml-auto flex items-center gap-1.5 text-xs text-text-secondary">
						<span
							className={online ? "size-1.5 rounded-full bg-emerald-300" : "size-1.5 rounded-full bg-orange-300"}
						/>
						{online ? "已连接" : "重连中"}
					</span>
					<button type="button" className="p-1 lg:hidden" aria-label="查看开场记录" onClick={() => setOpen(true)}>
						<BookOpenText size={20} />
					</button>
				</header>
				{state?.hosting === null ? (
					<p role="alert" className="px-4 py-2 text-xs text-orange-200">
						主持权无法核对，暂停写入
					</p>
				) : (
					state?.hosting?.targets.some((t) => !t.ready) && (
						<p role="alert" className="px-4 py-2 text-xs text-orange-200">
							{state.hosting.targets
								.filter((t) => !t.ready)
								.map((t) => t.board)
								.join("、")}
							未确认换任，暂停写入
						</p>
					)
				)}
				<div className="min-h-0 flex-1 overflow-y-auto px-5">
					<div className="mx-auto flex min-h-full max-w-2xl flex-col py-8">
						{!state?.messages.length && (
							<div className="my-auto space-y-5 py-6">
								<div className="flex items-center gap-2 text-sm font-medium text-orange-300">
									<CircleDot size={15} />
									主聊
								</div>
								<h2 className="text-3xl leading-tight font-semibold tracking-tight sm:text-4xl">
									今天想接着聊什么？
								</h2>
								<p className="max-w-md text-sm leading-6 text-text-secondary">
									这里有一条关于周报的示例决定。可以先找回原话，再继续讨论。
								</p>
								<div className="flex flex-wrap gap-2">
									{["上次周报的要求是什么？", "帮我拟一份示例周报"].map((q) => (
										<button
											type="button"
											key={q}
											onClick={() => {
												edit(q);
												field.current?.focus();
											}}
											disabled={posting || !!unconfirmed || !!text}
											className="flex items-center gap-3 rounded-full border border-border-bright px-4 py-2.5 text-sm hover:bg-surface-2 disabled:opacity-50"
										>
											{q}
											<CornerDownLeft className="text-text-secondary" size={14} />
										</button>
									))}
								</div>
							</div>
						)}
						{state?.messages.map((m) => (
							<article key={m.inputId} className="mb-7 text-[15px] leading-7">
								<p className="ml-auto w-fit max-w-[90%] rounded-2xl rounded-br-md bg-surface-3 px-4 py-2.5 whitespace-pre-wrap break-words">
									{m.text}
								</p>
								<div className="mt-5 mb-2 flex items-center gap-2 text-xs text-text-secondary">
									<Orbit size={16} className="text-orange-300" />
									Chief of Staff · {clock(m.recordedAt)}
								</div>
								{m.reply ? (
									<p className="whitespace-pre-wrap break-words">{m.reply}</p>
								) : (
									<div className="flex items-center gap-2 text-sm text-text-secondary" role="status">
										{m.inputStatus === "failed" ? (
											"本轮未完成，请检查模型与存储状态"
										) : m.inputStatus === "filtered" ? (
											"本轮已完成，回复不适合在体验环境显示"
										) : m.inputStatus === "timed_out" ? (
											"响应超时，结果未知，未重发"
										) : m.inputStatus === "not_recorded" ? (
											"原话未能保存，未提交给模型"
										) : m.inputStatus === "interrupted_before_start" ? (
											"已在连接前停止"
										) : m.inputStatus === "unknown" ? (
											"本轮结果未知，未重发"
										) : m.inputStatus === "interrupted" ? (
											"已停止这一轮"
										) : (
											<>
												<LoaderCircle className="animate-spin" size={14} />
												{m.turnId ? "正在回答…" : "已收到，正在连接模型…"}
											</>
										)}
									</div>
								)}
							</article>
						))}
						<div ref={bottom} />
					</div>
				</div>
				<div className="mx-auto w-full max-w-3xl px-4 pb-5 sm:px-9">
					{expired && (
						<p role="alert" className="mb-3 text-sm text-orange-200">
							会话已失效，
							<button type="button" className="underline" onClick={() => window.location.reload()}>
								刷新页面重新连接
							</button>
						</p>
					)}
					{unconfirmed && !posting && (
						<div role="status" className="mb-2 text-sm text-orange-200">
							接收结果未知，已保留原文。
							<button type="button" className="underline" onClick={() => void refresh()}>
								核对记录
							</button>{" "}
							{online && notFound && (
								<button
									type="button"
									className="underline"
									onClick={() => {
										sessionStorage.removeItem(pendingKey);
										setUnconfirmed(null);
										setNotFound(false);
									}}
								>
									查无这条记录，恢复编辑
								</button>
							)}
						</div>
					)}
					{error && (
						<p role="alert" className="mb-3 text-sm text-orange-200">
							{error}
						</p>
					)}
					<form
						className="rounded-2xl border border-border-bright bg-surface-1 p-3 shadow-lg focus-within:border-orange-300/60"
						onSubmit={(e) => {
							e.preventDefault();
							void send();
						}}
					>
						<textarea
							ref={field}
							aria-label="消息"
							readOnly={posting || !!unconfirmed}
							maxLength={6000}
							rows={3}
							className="max-h-48 w-full resize-none bg-transparent px-1.5 py-1 text-base outline-none placeholder:text-text-secondary"
							placeholder="写一条模拟消息…"
							value={text}
							onPaste={(e) => markTransfer("paste", e.clipboardData)}
							onDrop={(e) => markTransfer("drop", e.dataTransfer)}
							onBlur={() => {
								ime.current = false;
							}}
							onCompositionStart={() => {
								ime.current = true;
							}}
							onCompositionEnd={() => {
								ime.current = false;
							}}
							onChange={(e) => {
								const event = e.nativeEvent as InputEvent;
								const composing = ime.current || event.isComposing;
								const inputType = event.inputType || "";
								edit(
									e.target.value,
									composing && inputType === "insertText" ? "insertCompositionText" : inputType,
								);
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
									e.preventDefault();
									void send();
								}
							}}
						/>
						<div className="flex items-center justify-between gap-2 pl-2 text-xs text-text-secondary">
							<span>Codex · Astra 6.3</span>
							{busy ? (
								<button
									type="button"
									onClick={() => void stop()}
									className="flex items-center gap-2 rounded-full border border-border-bright px-3 py-2 text-text-primary"
								>
									<Square size={12} />
									停止
								</button>
							) : (
								<button
									type="submit"
									aria-label="发送"
									disabled={!!unconfirmed || posting || !state?.writable || !online || !text.trim() || busy}
									className="rounded-full bg-orange-300 p-2.5 text-neutral-900 hover:bg-orange-200 disabled:opacity-40"
								>
									<ArrowUp size={19} />
								</button>
							)}
						</div>
					</form>
					<p className="pt-3 text-center text-xs text-text-secondary">仅使用合成内容 · 不操作真实看板</p>
				</div>
			</main>
			{state && (
				<div
					className={cn(
						open
							? "absolute inset-0 z-10 ml-auto w-full max-w-sm lg:static"
							: "hidden w-80 shrink-0 lg:block xl:w-96",
					)}
				>
					<Context opening={state.opening} onClose={() => setOpen(false)} />
				</div>
			)}
		</div>
	);
}
